using System.Net;
using System.Text;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.LlmGw.Alerts;
using PrdAgent.LlmGw.KeyPockets;
using PrdAgent.LlmGw.LogicalModels;
using Xunit;

namespace PrdAgent.Tests;

public sealed class GatewayPocketAndFlatPoolTests
{
    [Fact]
    public void 三口袋选路_平时固定走1号主力保缓存_欠费顺延2与3号_到充值时间自动归位1号()
    {
        var now = new DateTime(2026, 12, 23, 3, 0, 0, DateTimeKind.Utc); // 11:00 UTC+8
        var group = new GatewayKeyPocketGroup
        {
            Id = "pg-main",
            Enabled = true,
            Pockets =
            [
                new GatewayKeyPocketSlot { Slot = 3, ApiKeyEncrypted = "enc-3", State = "ready" },
                new GatewayKeyPocketSlot { Slot = 1, ApiKeyEncrypted = "enc-1", State = "ready" },
                new GatewayKeyPocketSlot { Slot = 2, ApiKeyEncrypted = "enc-2", State = "ready" },
            ],
        };

        // 1. 平时永远排成 1 -> 2 -> 3，绝不乱轮询
        var normal = GatewayKeyPocketPolicy.SelectOrderedEligiblePockets(group, now);
        Assert.Equal([1, 2, 3], normal.Select(x => x.Pocket.Slot).ToArray());
        Assert.All(normal, x => Assert.False(x.IsRefillTrial));

        // 2. 1号耗尽且未到 18:00 (10:00 UTC) 充值点 -> 2号顶上排第一，3号后备
        var slot1 = group.Pockets.First(p => p.Slot == 1);
        slot1.State = "exhausted";
        slot1.NextRefillAt = new DateTime(2026, 12, 23, 10, 0, 0, DateTimeKind.Utc); // 18:00 UTC+8

        var duringExhaustion = GatewayKeyPocketPolicy.SelectOrderedEligiblePockets(group, now);
        Assert.Equal([2, 3], duringExhaustion.Select(x => x.Pocket.Slot).ToArray());

        // 3. 到达 18:00 (10:00 UTC) 财务充值时间 -> 1号自动重回首位并标记 IsRefillTrial=true
        var afterRefill = GatewayKeyPocketPolicy.SelectOrderedEligiblePockets(
            group,
            new DateTime(2026, 12, 23, 10, 0, 1, DateTimeKind.Utc));
        Assert.Equal([1, 2, 3], afterRefill.Select(x => x.Pocket.Slot).ToArray());
        Assert.True(afterRefill[0].IsRefillTrial);
        Assert.False(afterRefill[1].IsRefillTrial);
    }

    [Fact]
    public void 多口袋选路_支持最多6个槽位按序1到4接力与独立月度刷新日()
    {
        Assert.Equal(6, GatewayKeyPocketGroup.MaxPockets);
        Assert.Equal(GatewayKeyPocketGroup.MaxPockets, PocketSchedulePolicy.MaxPockets);

        var now = new DateTime(2026, 12, 28, 8, 0, 0, DateTimeKind.Utc);
        var group = new GatewayKeyPocketGroup
        {
            Id = "pg-four",
            Enabled = true,
            Pockets =
            [
                new GatewayKeyPocketSlot { Slot = 4, Label = "陈洁", ApiKeyEncrypted = "enc-4", RefillSchedule = "monthly:23:00:00", State = "ready" },
                new GatewayKeyPocketSlot { Slot = 2, Label = "公共机", ApiKeyEncrypted = "enc-2", RefillSchedule = "monthly:8:00:00", State = "exhausted", NextRefillAt = new DateTime(2027, 1, 7, 16, 0, 0, DateTimeKind.Utc) },
                new GatewayKeyPocketSlot { Slot = 1, Label = "主key", ApiKeyEncrypted = "enc-1", RefillSchedule = "monthly:18:00:00", State = "exhausted", NextRefillAt = new DateTime(2027, 1, 17, 16, 0, 0, DateTimeKind.Utc) },
                new GatewayKeyPocketSlot { Slot = 3, Label = "雅珊", ApiKeyEncrypted = "enc-3", RefillSchedule = "monthly:14:00:00", State = "ready" },
            ],
        };

        // 1、2 号耗尽时顺延 3 -> 4
        var mid = GatewayKeyPocketPolicy.SelectOrderedEligiblePockets(group, now);
        Assert.Equal([3, 4], mid.Select(x => x.Pocket.Slot).ToArray());

        // 1 月 8 日 00:00 UTC+8 到点：2 号先回血顶回最前（2 -> 3 -> 4），1 号仍在等 18 日
        var jan8 = GatewayKeyPocketPolicy.SelectOrderedEligiblePockets(group, new DateTime(2027, 1, 7, 16, 0, 1, DateTimeKind.Utc));
        Assert.Equal([2, 3, 4], jan8.Select(x => x.Pocket.Slot).ToArray());
        Assert.True(jan8[0].IsRefillTrial);

        // 1 月 18 日 00:00 UTC+8 到点：1 号回血归位首位（1 -> 2 -> 3 -> 4）
        var jan18 = GatewayKeyPocketPolicy.SelectOrderedEligiblePockets(group, new DateTime(2027, 1, 17, 16, 0, 1, DateTimeKind.Utc));
        Assert.Equal([1, 2, 3, 4], jan18.Select(x => x.Pocket.Slot).ToArray());
        Assert.True(jan18[0].IsRefillTrial);
    }

    [Theory]
    [InlineData("daily:10:00,18:00", 480, "2026-12-23T01:30:00Z", "2026-12-23T02:00:00Z")] // 09:30 -> 10:00 UTC+8
    [InlineData("daily:10:00,18:00", 480, "2026-12-23T03:00:00Z", "2026-12-23T10:00:00Z")] // 11:00 -> 18:00 UTC+8
    [InlineData("daily:10:00,18:00", 480, "2026-12-23T11:00:00Z", "2026-12-24T02:00:00Z")] // 19:00 -> 次日 10:00 UTC+8
    [InlineData("interval:6h", 480, "2026-12-23T03:00:00Z", "2026-12-23T09:00:00Z")]
    [InlineData("monthly:1:00:00", 480, "2026-12-23T03:00:00Z", "2026-12-31T16:00:00Z")] // 2027-01-01 00:00 UTC+8
    [InlineData("monthly:8:00:00", 480, "2026-12-28T08:00:00Z", "2027-01-07T16:00:00Z")] // 2027-01-08 00:00 UTC+8
    [InlineData("monthly:14:00:00", 480, "2026-12-28T08:00:00Z", "2027-01-13T16:00:00Z")] // 2027-01-14 00:00 UTC+8
    [InlineData("monthly:18:00:00", 480, "2026-12-28T08:00:00Z", "2027-01-17T16:00:00Z")] // 2027-01-18 00:00 UTC+8
    [InlineData("monthly:23:00:00", 480, "2026-12-28T08:00:00Z", "2027-01-22T16:00:00Z")] // 2027-01-23 00:00 UTC+8
    [InlineData("manual", 480, "2026-12-23T03:00:00Z", null)]
    public void 财务自动充值时间判据_数据面与控制台镜像逐例一致(
        string schedule,
        int tzOffsetMinutes,
        string fromIso,
        string? expectedIso)
    {
        var fromUtc = DateTime.Parse(fromIso, null, System.Globalization.DateTimeStyles.AdjustToUniversal);
        var coreNext = GatewayKeyPocketPolicy.ComputeNextRefillUtc(schedule, tzOffsetMinutes, fromUtc);
        var mirrorNext = PocketSchedulePolicy.ComputeNextRefillUtc(schedule, tzOffsetMinutes, fromUtc);

        Assert.Equal(coreNext, mirrorNext);
        Assert.Equal(GatewayKeyPocketPolicy.DescribeSchedule(schedule), PocketSchedulePolicy.DescribeSchedule(schedule));
        if (expectedIso is null)
        {
            Assert.Null(coreNext);
        }
        else
        {
            var expectedUtc = DateTime.Parse(expectedIso, null, System.Globalization.DateTimeStyles.AdjustToUniversal);
            Assert.Equal(expectedUtc, coreNext);
        }
    }

    [Fact]
    public async Task 当次请求欠费无感接力_1切2切3返回200且不污染熔断器_遇503宕机绝不浪费同上游2与3号口袋()
    {
        // Case A：非流式请求中 1号报 429 insufficient_quota -> 2号报 402 -> 3号正常返回 200 OK
        var seenAuthHeaders = new List<string>();
        var handlerA = new SequenceHttpHandler(req =>
        {
            var auth = req.Headers.Authorization?.Parameter ?? "";
            seenAuthHeaders.Add(auth);
            return auth switch
            {
                "sk-pocket-1" => JsonResponse(HttpStatusCode.TooManyRequests, "{\"error\":{\"type\":\"insufficient_quota\",\"message\":\"quota exhausted\"}}"),
                "sk-pocket-2" => JsonResponse(HttpStatusCode.PaymentRequired, "Payment required"),
                "sk-pocket-3" => JsonResponse(HttpStatusCode.OK, "{\"id\":\"chatcmpl-ok\",\"choices\":[{\"message\":{\"role\":\"assistant\",\"content\":\"3号兜底成功响应\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":6,\"total_tokens\":16}}"),
                _ => JsonResponse(HttpStatusCode.Unauthorized, "unexpected key"),
            };
        });

        var resolverA = new PocketStubModelResolver(() => BuildPocketResolution());
        var gatewayA = new LlmGateway(
            resolverA,
            new SingleHandlerHttpClientFactory(handlerA),
            NullLogger<LlmGateway>.Instance,
            configuration: new ConfigurationBuilder().Build());

        var respA = await gatewayA.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent.chat::chat",
            ModelType = "chat",
            RequestBody = new System.Text.Json.Nodes.JsonObject
            {
                ["messages"] = new System.Text.Json.Nodes.JsonArray
                {
                    new System.Text.Json.Nodes.JsonObject { ["role"] = "user", ["content"] = "你好" },
                },
            },
        });

        Assert.True(respA.Success);
        Assert.Equal(200, respA.StatusCode);
        Assert.Equal("3号兜底成功响应", respA.Content);
        Assert.Equal(["sk-pocket-1", "sk-pocket-2", "sk-pocket-3"], seenAuthHeaders);
        Assert.Equal([1, 2], resolverA.ExhaustedSlots);
        Assert.Equal(0, resolverA.FailureCount);
        Assert.Equal(1, resolverA.SuccessCount);

        // Case B：遇到上游 503 全网宕机，绝不在同上游的 2、3 号口袋浪费重试，也不把 1 号口袋误判成欠费
        var seenOutageHeaders = new List<string>();
        var handlerB = new SequenceHttpHandler(req =>
        {
            seenOutageHeaders.Add(req.Headers.Authorization?.Parameter ?? "");
            return JsonResponse(HttpStatusCode.ServiceUnavailable, "{\"error\":{\"message\":\"upstream cluster down\"}}");
        });
        var resolverB = new PocketStubModelResolver(() => BuildPocketResolution());
        var gatewayB = new LlmGateway(
            resolverB,
            new SingleHandlerHttpClientFactory(handlerB),
            NullLogger<LlmGateway>.Instance,
            configuration: new ConfigurationBuilder().Build());

        var respB = await gatewayB.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent.chat::chat",
            ModelType = "chat",
            RequestBody = new System.Text.Json.Nodes.JsonObject
            {
                ["messages"] = new System.Text.Json.Nodes.JsonArray
                {
                    new System.Text.Json.Nodes.JsonObject { ["role"] = "user", ["content"] = "测试宕机" },
                },
            },
        });

        Assert.False(respB.Success);
        Assert.Equal(["sk-pocket-1"], seenOutageHeaders);
        Assert.Empty(resolverB.ExhaustedSlots);
        Assert.Equal(1, resolverB.FailureCount);
    }

    [Fact]
    public async Task 流式请求首字节前1号口袋欠费_当次流无感切2号口袋正常吐字()
    {
        var seenAuth = new List<string>();
        var handler = new SequenceHttpHandler(req =>
        {
            var auth = req.Headers.Authorization?.Parameter ?? "";
            seenAuth.Add(auth);
            if (auth == "sk-pocket-1")
            {
                return JsonResponse(HttpStatusCode.Forbidden, "{\"error\":{\"code\":\"AccountOverdueError\",\"message\":\"overdue\"}}");
            }

            const string sse =
                "data: {\"id\":\"1\",\"choices\":[{\"delta\":{\"content\":\"无感接力\"}}]}\n\n" +
                "data: {\"id\":\"1\",\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n" +
                "data: [DONE]\n\n";
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(sse, Encoding.UTF8, "text/event-stream"),
            };
        });

        var resolver = new PocketStubModelResolver(() => BuildPocketResolution(isRefillTrialOnSlot2: true));
        var gateway = new LlmGateway(
            resolver,
            new SingleHandlerHttpClientFactory(handler),
            NullLogger<LlmGateway>.Instance,
            configuration: new ConfigurationBuilder().Build());

        var chunks = new List<GatewayStreamChunk>();
        await foreach (var chunk in gateway.StreamAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent.chat::chat",
            ModelType = "chat",
            RequestBody = new System.Text.Json.Nodes.JsonObject
            {
                ["messages"] = new System.Text.Json.Nodes.JsonArray
                {
                    new System.Text.Json.Nodes.JsonObject { ["role"] = "user", ["content"] = "流式测试" },
                },
            },
        }))
        {
            chunks.Add(chunk);
        }

        Assert.DoesNotContain(chunks, c => c.Type == GatewayChunkType.Error);
        Assert.Equal("无感接力", string.Concat(chunks.Where(c => c.Type == GatewayChunkType.Text).Select(c => c.Content)));
        Assert.Equal(["sk-pocket-1", "sk-pocket-2"], seenAuth);
        Assert.Equal([1], resolver.ExhaustedSlots);
        Assert.Equal([2], resolver.RecoveredSlots);
    }

    [Fact]
    public void 扁平四策略与零权重池内兜底位_数据面与控制台镜像逐种子一致()
    {
        var coreRoutes = new List<GatewayRouteSelection.RouteCandidate>
        {
            new("up-a", Priority: 20, Weight: 80, HealthStatus: 0, Enabled: true, TargetUsable: true, AvgLatencyMs: 620),
            new("up-b", Priority: 10, Weight: 20, HealthStatus: 0, Enabled: true, TargetUsable: true, AvgLatencyMs: 240),
            new("up-standby", Priority: 30, Weight: 0, HealthStatus: 0, Enabled: true, TargetUsable: true, AvgLatencyMs: 180),
        };
        var mirrorRoutes = new List<CallTracePlanner.RouteCandidate>
        {
            new("up-a", Priority: 20, Weight: 80, HealthStatus: 0, Enabled: true, TargetUsable: true, AvgLatencyMs: 620),
            new("up-b", Priority: 10, Weight: 20, HealthStatus: 0, Enabled: true, TargetUsable: true, AvgLatencyMs: 240),
            new("up-standby", Priority: 30, Weight: 0, HealthStatus: 0, Enabled: true, TargetUsable: true, AvgLatencyMs: 180),
        };

        // 1. 四种策略在所有随机种子下两侧队列完全一致
        foreach (var strategy in new[] { "priority", "weighted", "round_robin", "least_latency" })
        {
            for (uint seed = 0; seed < 120; seed++)
            {
                var cq = GatewayRouteSelection.QueueByStrategy(coreRoutes, strategy, seed).Select(x => x.Id).ToList();
                var mq = CallTracePlanner.QueueByStrategy(mirrorRoutes, strategy, seed).Select(x => x.Id).ToList();
                Assert.Equal(cq, mq);
            }
        }

        // 2. 权重模式下 0% 兜底位平时绝不抢占队首，但保留在队尾当热备
        for (uint seed = 0; seed < 300; seed++)
        {
            var q = GatewayRouteSelection.QueueByStrategy(coreRoutes, "weighted", seed);
            Assert.NotEqual("up-standby", q[0].Id);
            Assert.Equal("up-standby", q[^1].Id);
        }
        var share = GatewayRouteSelection.WeightShare(coreRoutes);
        Assert.DoesNotContain(share, s => s.Id == "up-standby");
        Assert.Equal(100.0, share.Sum(s => s.Percent));

        // 3. 当正权重上游全部熔断（HealthStatus = 2）时，0% 兜底位自动 100% 顶上接管！
        var mainDown = new List<GatewayRouteSelection.RouteCandidate>
        {
            coreRoutes[0] with { HealthStatus = GatewayRouteSelection.HealthUnavailable },
            coreRoutes[1] with { HealthStatus = GatewayRouteSelection.HealthUnavailable },
            coreRoutes[2],
        };
        var rescued = GatewayRouteSelection.QueueByStrategy(mainDown, "weighted", seed: 42);
        Assert.Single(rescued);
        Assert.Equal("up-standby", rescued[0].Id);

        // 4. 最低延迟优先策略按 AvgLatencyMs 升序选最快线路
        var fastest = GatewayRouteSelection.QueueByStrategy(coreRoutes, "least_latency", seed: 0);
        Assert.Equal(["up-standby", "up-b", "up-a"], fastest.Select(x => x.Id).ToArray());

        // 5. 均匀轮询按 seed 1:1 循环轮转队首
        var rrHeads = Enumerable.Range(0, 3)
            .Select(i => GatewayRouteSelection.QueueByStrategy(coreRoutes, "round_robin", (uint)i)[0].Id)
            .Distinct()
            .Count();
        Assert.Equal(3, rrHeads);
    }

    [Theory]
    [InlineData("https://api.day.app", true)]
    [InlineData("https://bark.example.com:8443", true)]
    [InlineData("http://api.day.app", false)]
    [InlineData("https://localhost:8080", false)]
    [InlineData("https://127.0.0.1", false)]
    [InlineData("https://10.0.0.8", false)]
    [InlineData("https://172.16.5.4", false)]
    [InlineData("https://192.168.1.10", false)]
    [InlineData("https://169.254.169.254", false)]
    public void Bark服务器地址安全校验_拦截非HTTPS与私网回环SSRF(string url, bool expectedSafe)
    {
        Assert.Equal(expectedSafe, BarkAlertConsoleService.IsSafeBarkUrlFormat(url));
        Assert.Equal(expectedSafe, GatewayBarkAlertService.IsSafeBarkServerUrl(url));
    }

    [Theory]
    [InlineData("AbCdEf123456", "AbCdEf123456")]
    [InlineData("https://api.day.app/MyIphoneKey9988/", "MyIphoneKey9988")]
    [InlineData("https://api.day.app/MyIphoneKey9988/测试标题/内容", "MyIphoneKey9988")]
    public void Bark设备Key提取_兼容直接粘贴整条App复制链接(string input, string expectedKey)
    {
        Assert.Equal(expectedKey, BarkAlertConsoleService.ExtractCleanBarkDeviceKey(input));
    }

    [Fact]
    public async Task Raw请求经ResolveModelAsync与SendRawWithResolutionAsync_完整保留三口袋欠费接力并锁定密钥指纹()
    {
        var seenAuth = new List<string>();
        var handler = new SequenceHttpHandler(req =>
        {
            var auth = req.Headers.Authorization?.Parameter ?? "";
            seenAuth.Add(auth);
            return auth switch
            {
                "sk-pocket-1" => JsonResponse(HttpStatusCode.PaymentRequired, "{\"error\":{\"code\":\"insufficient_quota\",\"message\":\"Payment required\"}}"),
                "sk-pocket-2" => JsonResponse(HttpStatusCode.OK, "{\"created\":1,\"data\":[{\"url\":\"https://example.com/ok.png\"}]}"),
                _ => JsonResponse(HttpStatusCode.Unauthorized, "unexpected"),
            };
        });

        var resolver = new PocketStubModelResolver(() => BuildPocketResolution(pocketKeyFingerprint: "sk-p…et-1"));

        var gateway = new LlmGateway(
            resolver,
            new SingleHandlerHttpClientFactory(handler),
            NullLogger<LlmGateway>.Instance,
            configuration: new ConfigurationBuilder().Build());

        var preResolved = await gateway.ResolveModelAsync("prd-agent.chat::chat", "chat");
        Assert.True(preResolved.Success);
        // 确认 [JsonIgnore] 保护生效：序列化为 JSON 时不泄露备用口袋明文密钥
        var json = System.Text.Json.JsonSerializer.Serialize(preResolved);
        Assert.DoesNotContain("sk-pocket-2", json, StringComparison.Ordinal);

        var rawResp = await gateway.SendRawWithResolutionAsync(
            new GatewayRawRequest
            {
                AppCallerCode = "prd-agent.chat::chat",
                ModelType = "chat",
                EndpointPath = "/v1/images/generations",
                RequestBody = new System.Text.Json.Nodes.JsonObject
                {
                    ["prompt"] = "draw a quiet console",
                },
            },
            preResolved);

        Assert.True(rawResp.Success);
        Assert.Equal(200, rawResp.StatusCode);
        Assert.Equal(["sk-pocket-1", "sk-pocket-2"], seenAuth);
        Assert.Equal([1], resolver.ExhaustedSlots);
        Assert.Equal(["sk-p…et-1"], resolver.ExhaustedFingerprints);
    }

    [Fact]
    public async Task 异步视频任务经2号口袋提交成功后_持久化任务口袋归属且回血恢复核验密钥指纹()
    {
        var handler = new SequenceHttpHandler(req =>
        {
            var auth = req.Headers.Authorization?.Parameter ?? "";
            return auth switch
            {
                "sk-pocket-1" => JsonResponse(HttpStatusCode.PaymentRequired, "{\"error\":{\"code\":\"insufficient_quota\",\"message\":\"Payment required\"}}"),
                "sk-pocket-2" => JsonResponse(HttpStatusCode.OK, "{\"id\":\"vid_job_999\",\"status\":\"queued\"}"),
                _ => JsonResponse(HttpStatusCode.Unauthorized, "unexpected"),
            };
        });

        var resolver = new PocketStubModelResolver(() => BuildPocketResolution(isRefillTrialOnSlot2: true, pocketKeyFingerprint: "sk-p…et-1"));
        var gateway = new LlmGateway(
            resolver,
            new SingleHandlerHttpClientFactory(handler),
            NullLogger<LlmGateway>.Instance,
            configuration: new ConfigurationBuilder().Build());

        var preResolved = await gateway.ResolveModelAsync("prd-agent.chat::chat", "chat");
        var submitResp = await gateway.SendRawWithResolutionAsync(
            new GatewayRawRequest
            {
                AppCallerCode = "prd-agent.chat::chat",
                ModelType = "chat",
                EndpointPath = "/videos",
                HttpMethod = "POST",
                RequestBody = new System.Text.Json.Nodes.JsonObject { ["prompt"] = "ocean sunrise" },
            },
            preResolved);

        Assert.True(submitResp.Success);
        Assert.Equal([2], resolver.RecoveredSlots);
        Assert.Equal(["sk-p…et-2"], resolver.RecoveredFingerprints);
        Assert.Single(resolver.BoundAsyncTasks);
        Assert.Equal(("vid_job_999", "off-1", "pg-1", 2, "sk-p…et-2"), resolver.BoundAsyncTasks[0]);
    }

    [Fact]
    public void 全池瘫痪紧急响铃判据_单条线路500未重放但仍有备用线路时绝不误报()
    {
        var poolRoute = BuildPocketResolution();
        Assert.False(LlmGateway.ShouldEmitPoolAllUnavailableBarkAlert(
            poolRoute, statusCode: 500, errorBodyOrReason: "upstream internal error", allCandidatesExhausted: false));
        Assert.True(LlmGateway.ShouldEmitPoolAllUnavailableBarkAlert(
            poolRoute, statusCode: 503, errorBodyOrReason: "all routes down", allCandidatesExhausted: true));
        Assert.False(LlmGateway.ShouldEmitPoolAllUnavailableBarkAlert(
            poolRoute, statusCode: 400, errorBodyOrReason: "invalid parameter", allCandidatesExhausted: true));
    }

    [Fact]
    public async Task Raw语音请求HTTP200但返回非音频错误正文时_不误提交回血口袋恢复()
    {
        var call = 0;
        var handler = new SequenceHttpHandler(_ =>
        {
            call++;
            if (call == 1)
            {
                return JsonResponse(HttpStatusCode.OK, "{\"error\":\"tts frame broken\"}");
            }
            var audioResp = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent([0x49, 0x44, 0x33, 0x04, 0x00, 0x00]),
            };
            audioResp.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("audio/mpeg");
            return audioResp;
        });

        ModelResolutionResult BuildSpeechTrial()
        {
            var r = BuildPocketResolution(pocketKeyFingerprint: "sk-p…et-1");
            r.PocketIsRefillTrial = true;
            return r;
        }

        var resolver = new PocketStubModelResolver(BuildSpeechTrial);
        var gateway = new LlmGateway(
            resolver,
            new SingleHandlerHttpClientFactory(handler),
            NullLogger<LlmGateway>.Instance,
            configuration: new ConfigurationBuilder().Build());

        var failedSpeech = await gateway.SendRawWithResolutionAsync(
            new GatewayRawRequest
            {
                AppCallerCode = "prd-agent.speech::tts",
                ModelType = "tts",
                EndpointPath = "/v1/audio/speech",
                ExpectBinaryResponse = true,
                RequestBody = new System.Text.Json.Nodes.JsonObject { ["input"] = "你好" },
            },
            (await gateway.ResolveModelAsync("prd-agent.speech::tts", "tts")));

        Assert.False(failedSpeech.Success);
        Assert.Equal("TTS_RESPONSE_NOT_AUDIO", failedSpeech.ErrorCode);
        Assert.Empty(resolver.RecoveredSlots);

        var okSpeech = await gateway.SendRawWithResolutionAsync(
            new GatewayRawRequest
            {
                AppCallerCode = "prd-agent.speech::tts",
                ModelType = "tts",
                EndpointPath = "/v1/audio/speech",
                ExpectBinaryResponse = true,
                RequestBody = new System.Text.Json.Nodes.JsonObject { ["input"] = "你好" },
            },
            (await gateway.ResolveModelAsync("prd-agent.speech::tts", "tts")));

        Assert.True(okSpeech.Success);
        Assert.Equal([1], resolver.RecoveredSlots);
        Assert.Equal(["sk-p…et-1"], resolver.RecoveredFingerprints);
    }

    [Fact]
    public async Task Raw请求多候选切换与全池耗尽_同步触发Bark上游切换与全池瘫痪通知()
    {
        var handler = new SequenceHttpHandler(req =>
        {
            var host = req.RequestUri?.Host ?? "";
            return host == "api.openai.com"
                ? JsonResponse(HttpStatusCode.TooManyRequests, "{\"error\":{\"type\":\"rate_limit_exceeded\",\"message\":\"RPM limit\"}}")
                : JsonResponse(HttpStatusCode.Unauthorized, "{\"error\":{\"code\":\"invalid_api_key\",\"message\":\"bad key\"}}");
        });

        ModelResolutionResult BuildTwoCandidatePool()
        {
            var primary = new ModelResolutionResult
            {
                Success = true,
                ResolutionType = "LogicalModel",
                LogicalModelId = "lm-img",
                LogicalModelPublicId = "default-generation",
                OfferingId = "off-a",
                OfferingTargetKind = "model",
                ActualModel = "gpt-image-1",
                ActualPlatformId = "plat-openai",
                ActualPlatformName = "OpenAI",
                ApiUrl = "https://api.openai.com",
                ApiKey = "sk-a",
                PlatformType = "openai",
                Protocol = "openai",
                RetryCandidates =
                [
                    new ModelResolutionResult
                    {
                        Success = true,
                        ResolutionType = "LogicalModel",
                        LogicalModelId = "lm-img",
                        LogicalModelPublicId = "default-generation",
                        OfferingId = "off-b",
                        OfferingTargetKind = "model",
                        ActualModel = "flux-pro",
                        ActualPlatformId = "plat-backup",
                        ActualPlatformName = "BackupCloud",
                        ApiUrl = "https://api.backup.example.com",
                        ApiKey = "sk-b",
                        PlatformType = "openai",
                        Protocol = "openai",
                    }
                ]
            };
            return primary;
        }

        var resolver = new PocketStubModelResolver(BuildTwoCandidatePool);
        var gateway = new LlmGateway(
            resolver,
            new SingleHandlerHttpClientFactory(handler),
            NullLogger<LlmGateway>.Instance,
            configuration: new ConfigurationBuilder().Build());
        var barkEvents = new List<(string Kind, string Target, int Status)>();
        gateway.BarkEventObserverForTest = (kind, target, status) => barkEvents.Add((kind, target, status));

        var preResolved = await gateway.ResolveModelAsync("prd-agent.image::generation", "generation");
        var rawResp = await gateway.SendRawWithResolutionAsync(
            new GatewayRawRequest
            {
                AppCallerCode = "prd-agent.image::generation",
                ModelType = "generation",
                EndpointPath = "/v1/images/generations",
                RequestBody = new System.Text.Json.Nodes.JsonObject { ["prompt"] = "mountain" },
            },
            preResolved);

        Assert.False(rawResp.Success);
        Assert.Equal(
            [
                ("upstream_failover", "OpenAI->BackupCloud", 429),
                ("all_unavailable", "default-generation", 401),
            ],
            barkEvents);
    }

    [Fact]
    public async Task 非流式对话HTTP200但正文含业务error或非协议载荷时_不误提交回血口袋恢复()
    {
        var call = 0;
        var handler = new SequenceHttpHandler(_ =>
        {
            call++;
            return call switch
            {
                1 => JsonResponse(HttpStatusCode.OK, "{\"error\":{\"message\":\"quota still frozen\"}}"),
                2 => JsonResponse(HttpStatusCode.OK, "{\"status\":\"gateway_warmup\"}"),
                _ => JsonResponse(HttpStatusCode.OK, "{\"id\":\"chatcmpl-1\",\"choices\":[{\"index\":0,\"message\":{\"role\":\"assistant\",\"content\":\"恢复正常\"},\"finish_reason\":\"stop\"}]}"),
            };
        });

        ModelResolutionResult BuildTrialSlot1()
        {
            var r = BuildPocketResolution(pocketKeyFingerprint: "••••••••");
            r.PocketKeyVersion = "kv-short-1";
            r.PocketIsRefillTrial = true;
            return r;
        }

        var resolver = new PocketStubModelResolver(BuildTrialSlot1);
        var gateway = new LlmGateway(
            resolver,
            new SingleHandlerHttpClientFactory(handler),
            NullLogger<LlmGateway>.Instance,
            configuration: new ConfigurationBuilder().Build());

        GatewayRequest MakeReq() => new()
        {
            AppCallerCode = "prd-agent.chat::chat",
            ModelType = "chat",
            RequestBody = new System.Text.Json.Nodes.JsonObject
            {
                ["messages"] = new System.Text.Json.Nodes.JsonArray
                {
                    new System.Text.Json.Nodes.JsonObject { ["role"] = "user", ["content"] = "ping" },
                },
            },
        };

        await gateway.SendAsync(MakeReq());
        Assert.Empty(resolver.RecoveredSlots);

        await gateway.SendAsync(MakeReq());
        Assert.Empty(resolver.RecoveredSlots);

        var ok = await gateway.SendAsync(MakeReq());
        Assert.True(ok.Success);
        Assert.Equal("恢复正常", ok.Content);
        Assert.Equal([1], resolver.RecoveredSlots);
        Assert.Equal(["kv-short-1"], resolver.RecoveredKeyVersions);
    }

    [Fact]
    public async Task 短密钥展示指纹均为圆点时_当次接力仍按独立凭据版本隔离耗尽与恢复写回()
    {
        var handler = new SequenceHttpHandler(req =>
        {
            var auth = req.Headers.Authorization?.Parameter ?? "";
            return auth == "sk-short-1"
                ? JsonResponse(HttpStatusCode.PaymentRequired, "{\"error\":{\"code\":\"insufficient_quota\",\"message\":\"exhausted\"}}")
                : JsonResponse(HttpStatusCode.OK, "{\"id\":\"chatcmpl-2\",\"choices\":[{\"index\":0,\"message\":{\"role\":\"assistant\",\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}");
        });

        var resolver = new PocketStubModelResolver(() =>
        {
            var r = BuildPocketResolution(isRefillTrialOnSlot2: true, pocketKeyFingerprint: "••••••••");
            r.ApiKey = "sk-short-1";
            r.PocketKeyVersion = "kv-slot1-verA";
            r.BackupPockets =
            [
                new GatewayResolvedPocket(2, "短钥超限卡", "sk-short-2", "••••••••", IsRefillTrial: true, KeyVersion: "kv-slot2-verB"),
            ];
            return r;
        });

        var gateway = new LlmGateway(
            resolver,
            new SingleHandlerHttpClientFactory(handler),
            NullLogger<LlmGateway>.Instance,
            configuration: new ConfigurationBuilder().Build());

        var resp = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent.chat::chat",
            ModelType = "chat",
            RequestBody = new System.Text.Json.Nodes.JsonObject
            {
                ["messages"] = new System.Text.Json.Nodes.JsonArray
                {
                    new System.Text.Json.Nodes.JsonObject { ["role"] = "user", ["content"] = "test short key" },
                },
            },
        });

        Assert.True(resp.Success);
        Assert.Equal([1], resolver.ExhaustedSlots);
        Assert.Equal(["kv-slot1-verA"], resolver.ExhaustedKeyVersions);
        Assert.Equal([2], resolver.RecoveredSlots);
        Assert.Equal(["kv-slot2-verB"], resolver.RecoveredKeyVersions);
    }

    [Fact]
    public async Task RefillTrialRecovery_NotifiesBarkOnlyWhenAtomicRecoveryMatched_AndSuppressesWhenStale()
    {
        var handler = new SequenceHttpHandler(_ =>
            JsonResponse(HttpStatusCode.OK, "{\"id\":\"chatcmpl-refill\",\"choices\":[{\"index\":0,\"message\":{\"role\":\"assistant\",\"content\":\"recovered\"},\"finish_reason\":\"stop\"}]}"));

        var resolver = new PocketStubModelResolver(() =>
        {
            var r = BuildPocketResolution();
            r.PocketIsRefillTrial = true;
            r.PocketKeyVersion = "kv-slot-1";
            return r;
        });

        var barkEvents = new List<(string Kind, string Target, int Status)>();
        var gateway = new LlmGateway(
            resolver,
            new SingleHandlerHttpClientFactory(handler),
            NullLogger<LlmGateway>.Instance,
            configuration: new ConfigurationBuilder().Build())
        {
            BarkEventObserverForTest = (kind, target, status) => barkEvents.Add((kind, target, status)),
        };

        var req = new GatewayRequest
        {
            AppCallerCode = "prd-agent.chat::chat",
            ModelType = "chat",
            RequestBody = new System.Text.Json.Nodes.JsonObject
            {
                ["messages"] = new System.Text.Json.Nodes.JsonArray
                {
                    new System.Text.Json.Nodes.JsonObject { ["role"] = "user", ["content"] = "trial" },
                },
            },
        };

        resolver.NextRecoverResult = true;
        var resp1 = await gateway.SendAsync(req);
        Assert.True(resp1.Success);
        Assert.Single(barkEvents);
        Assert.Equal(("refill_recovered", "OpenAI:主力对话口袋组:1", 200), barkEvents[0]);

        // 若并发请求已先行恢复或管理员已更换密钥导致原子更新未命中（MatchedCount == 0），不重复或误发恢复通知
        barkEvents.Clear();
        resolver.NextRecoverResult = false;
        var resp2 = await gateway.SendAsync(req);
        Assert.True(resp2.Success);
        Assert.Empty(barkEvents);
    }

    [Fact]
    public void ConsoleApiOfferingWriteAndPreviewPaths_PreserveZeroWeightStandbyInsteadOfClampingToOne()
    {
        var dir = new System.IO.DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !System.IO.File.Exists(System.IO.Path.Combine(dir.FullName, "llmgw", "console-api", "Program.cs")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        var program = System.IO.File.ReadAllText(System.IO.Path.Combine(dir!.FullName, "llmgw", "console-api", "Program.cs"));

        Assert.Contains("Math.Clamp(body?.Weight ?? 100, 0, 10000)", program, StringComparison.Ordinal);
        Assert.Contains("Builders<BsonDocument>.Update.Set(\"Weight\", Math.Clamp(body.Weight.Value, 0, 10000))", program, StringComparison.Ordinal);
        Assert.Contains("document[\"Weight\"] = Math.Clamp(body.Weight.Value, 0, 10000);", program, StringComparison.Ordinal);
        Assert.DoesNotContain("Math.Clamp(body?.Weight ?? 100, 1, 10000)", program, StringComparison.Ordinal);
        Assert.DoesNotContain("Math.Clamp(body.Weight.Value, 1, 10000)", program, StringComparison.Ordinal);
    }

    private static ModelResolutionResult BuildPocketResolution(bool isRefillTrialOnSlot2 = false, string? pocketKeyFingerprint = null) => new()
    {
        Success = true,
        ResolutionType = "LogicalModel",
        LogicalModelId = "lm-chat",
        LogicalModelPublicId = "default-chat",
        OfferingId = "off-1",
        OfferingTargetKind = "model",
        ActualModel = "gpt-4o",
        ActualPlatformId = "plat-openai",
        ActualPlatformName = "OpenAI",
        ApiUrl = "https://api.openai.com",
        ApiKey = "sk-pocket-1",
        PlatformType = "openai",
        Protocol = "openai",
        PocketGroupId = "pg-1",
        PocketGroupName = "主力对话口袋组",
        PocketSlot = 1,
        PocketKeyFingerprint = pocketKeyFingerprint,
        PocketKeyVersion = "kv-slot-1",
        BackupPockets =
        [
            new GatewayResolvedPocket(2, "超限卡", "sk-pocket-2", "sk-p…et-2", isRefillTrialOnSlot2, "kv-slot-2"),
            new GatewayResolvedPocket(3, "兜底卡", "sk-pocket-3", "sk-p…et-3", false, "kv-slot-3"),
        ],
    };

    private static HttpResponseMessage JsonResponse(HttpStatusCode code, string body) => new(code)
    {
        Content = new StringContent(body, Encoding.UTF8, "application/json"),
    };

    private sealed class SequenceHttpHandler(Func<HttpRequestMessage, HttpResponseMessage> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(responder(request));
    }

    private sealed class SingleHandlerHttpClientFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }

    private sealed class PocketStubModelResolver(Func<ModelResolutionResult> factory) : IModelResolver
    {
        public List<int> ExhaustedSlots { get; } = [];
        public List<string?> ExhaustedFingerprints { get; } = [];
        public List<string?> ExhaustedKeyVersions { get; } = [];
        public List<int> RecoveredSlots { get; } = [];
        public List<string?> RecoveredFingerprints { get; } = [];
        public List<string?> RecoveredKeyVersions { get; } = [];
        public List<(string TaskId, string? OfferingId, string GroupId, int Slot, string? Fingerprint)> BoundAsyncTasks { get; } = [];
        public int SuccessCount { get; private set; }
        public int FailureCount { get; private set; }

        public Task<ModelResolutionResult> ResolveAsync(
            string appCallerCode, string modelType, string? expectedModel = null,
            string? pinnedPlatformId = null, string? pinnedModelId = null, CancellationToken ct = default)
            => Task.FromResult(factory());

        public Task<List<AvailableModelPool>> GetAvailablePoolsAsync(string appCallerCode, string modelType, CancellationToken ct = default)
            => Task.FromResult(new List<AvailableModelPool>());

        public Task RecordSuccessAsync(ModelResolutionResult resolution, CancellationToken ct = default)
        {
            SuccessCount++;
            return Task.CompletedTask;
        }

        public Task RecordFailureAsync(ModelResolutionResult resolution, CancellationToken ct = default)
        {
            FailureCount++;
            return Task.CompletedTask;
        }

        public Task RecordUnavailableAsync(ModelResolutionResult resolution, CancellationToken ct = default)
            => Task.CompletedTask;

        public Task<DateTime?> MarkPocketExhaustedAsync(
            string tenantId, string pocketGroupId, int slot, string errorCode, string reason, CancellationToken ct = default, string? expectedKeyFingerprint = null, string? expectedKeyVersion = null)
        {
            ExhaustedSlots.Add(slot);
            ExhaustedFingerprints.Add(expectedKeyFingerprint);
            ExhaustedKeyVersions.Add(expectedKeyVersion);
            return Task.FromResult<DateTime?>(new DateTime(2026, 12, 23, 10, 0, 0, DateTimeKind.Utc));
        }

        public bool NextRecoverResult { get; set; } = true;

        public Task<bool> MarkPocketRecoveredAsync(string tenantId, string pocketGroupId, int slot, CancellationToken ct = default, string? expectedKeyFingerprint = null, string? expectedKeyVersion = null)
        {
            RecoveredSlots.Add(slot);
            RecoveredFingerprints.Add(expectedKeyFingerprint);
            RecoveredKeyVersions.Add(expectedKeyVersion);
            return Task.FromResult(NextRecoverResult);
        }

        public Task BindAsyncTaskPocketAsync(
            string tenantId, string providerTaskId, string? offeringId, string pocketGroupId, int pocketSlot, string? pocketKeyFingerprint, CancellationToken ct = default, string? pocketKeyIdentityHash = null)
        {
            BoundAsyncTasks.Add((providerTaskId, offeringId, pocketGroupId, pocketSlot, pocketKeyFingerprint));
            return Task.CompletedTask;
        }
    }
}
