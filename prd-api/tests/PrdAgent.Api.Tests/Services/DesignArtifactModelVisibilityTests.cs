using System.Reflection;
using Microsoft.Extensions.Configuration;
using Moq;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

/// <summary>
/// 模型可见性（Codex P1，2026-09-15）。`.claude/rules/ai-model-visibility.md` 的判定标准是
/// 「用户会因为换了个模型感知到结果差异 → 必须显示模型名」，网页生成与改写正落在里面。
/// Start 是唯一带解析结果的分片：模型池换人或故障转移之后，真正跑这一次的模型只在那里出现一次；
/// 执行器循环原先只留文本、思考与错误，把它整个丢掉，面板于是永远只显示运行时名字。
/// </summary>
public sealed class DesignArtifactModelVisibilityTests
{
    [Theory]
    [InlineData(DesignArtifactOperations.Generate, AppCallerRegistry.Admin.WebHosting.GenerateHtml)]
    [InlineData(DesignArtifactOperations.Edit, AppCallerRegistry.Admin.WebHosting.EditHtml)]
    public async Task SelectedWebPageModelUsesOnlyTheAvailableGatewayCatalog(string operation, string caller)
    {
        var resolver = new Mock<IModelResolver>(MockBehavior.Strict);
        resolver.Setup(x => x.GetAvailablePoolsAsync(caller, ModelTypes.Chat, It.IsAny<CancellationToken>()))
            .ReturnsAsync([
                new AvailableModelPool { Code = "selected-logical", Name = "可选模型", ResolutionType = "LogicalModel",
                    Models = [new PoolModelInfo { SupportsNativeResponses = true }] },
                new AvailableModelPool { Code = "chat-only", IsDefault = true, ResolutionType = "LogicalModel",
                    Models = [new PoolModelInfo { SupportsNativeResponses = false }] },
                new AvailableModelPool { Code = "private-physical", ResolutionType = "DirectModel",
                    Models = [new PoolModelInfo { SupportsNativeResponses = true }] },
            ]);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DesignArtifactRuntime:Model"] = "automatic-logical",
            ["DesignArtifactRuntime:ModelPoolId"] = "automatic-pool",
            ["DesignArtifactRuntime:RequestPolicy:OutputTokenMode"] = "omit",
        }).Build();

        var listed = Assert.Single(await DesignArtifactModelSelection.ListWebPageModelsAsync(resolver.Object, operation, default));
        Assert.Equal("selected-logical", listed.Id);
        var selected = await DesignArtifactModelSelection.CaptureForWebPageAsync(config, resolver.Object, listed.Id, operation, default);
        Assert.Equal("selected-logical", selected.Model);
        Assert.Null(selected.ModelPoolId);
        Assert.Equal("omit", selected.OutputTokenMode);
        var automatic = await DesignArtifactModelSelection.CaptureForWebPageAsync(config, null, null, operation, default);
        Assert.Equal("automatic-pool", automatic.ModelPoolId);
        await Assert.ThrowsAsync<DesignArtifactModelUnavailableException>(() =>
            DesignArtifactModelSelection.CaptureForWebPageAsync(config, resolver.Object, "chat-only", operation, default));
        await Assert.ThrowsAsync<DesignArtifactModelUnavailableException>(() =>
            DesignArtifactModelSelection.CaptureForWebPageAsync(config, resolver.Object, "private-physical", operation, default));
        await Assert.ThrowsAsync<DesignArtifactModelUnavailableException>(() =>
            DesignArtifactModelSelection.CaptureForWebPageAsync(config, resolver.Object, null, operation, default));
    }

    [Theory]
    [InlineData(DesignArtifactOperations.Generate, AppCallerRegistry.Admin.WebHosting.GenerateHtml)]
    [InlineData(DesignArtifactOperations.Edit, AppCallerRegistry.Admin.WebHosting.EditHtml)]
    public async Task AutomaticWebPageModelFollowsCallerDefaultAndPreservesPptPolicy(string operation, string caller)
    {
        var resolver = new Mock<IModelResolver>(MockBehavior.Strict);
        resolver.Setup(x => x.GetAvailablePoolsAsync(caller, ModelTypes.Chat, It.IsAny<CancellationToken>()))
            .ReturnsAsync([
                new AvailableModelPool { Code = "another-option", ResolutionType = "LogicalModel",
                    Models = [new PoolModelInfo { SupportsNativeResponses = true }] },
                new AvailableModelPool { Code = "future-design-model", IsDefault = true, ResolutionType = "LogicalModel",
                    Models = [new PoolModelInfo { SupportsNativeResponses = true }] },
            ]);
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DesignArtifactRuntime:Model"] = "ppt-budget-model",
            ["DesignArtifactRuntime:RequestPolicy:OutputTokenMode"] = "omit",
        }).Build();

        var automatic = await DesignArtifactModelSelection.CaptureForWebPageAsync(configuration, resolver.Object, null, operation, default);
        var selected = await DesignArtifactModelSelection.CaptureForWebPageAsync(configuration, resolver.Object, "another-option", operation, default);

        Assert.Equal("future-design-model", automatic.Model);
        Assert.Null(automatic.ModelPoolId);
        Assert.Equal("omit", automatic.OutputTokenMode);
        Assert.Equal("another-option", selected.Model);
        Assert.Equal("ppt-budget-model", DesignArtifactModelSelection.CaptureForNewRun(configuration).Model);
    }

    [Fact]
    public async Task QuickCreationResolvesConfiguredAliasThroughGatewayWithoutAcceptingUserAliases()
    {
        const string caller = AppCallerRegistry.Admin.WebHosting.GenerateHtml;
        const string alias = "workspace-model";
        const string publicModel = "workspace-model-v2";
        var resolver = new Mock<IModelResolver>(MockBehavior.Strict);
        resolver.Setup(x => x.ResolveMetadataAsync(caller, ModelTypes.Chat, alias, null, null, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ModelResolutionResult { Success = true, LogicalModelPublicId = publicModel });
        resolver.Setup(x => x.GetAvailablePoolsAsync(caller, ModelTypes.Chat, It.IsAny<CancellationToken>()))
            .ReturnsAsync([
                new AvailableModelPool { Code = publicModel, ResolutionType = "LogicalModel",
                    Models = [new PoolModelInfo { SupportsNativeResponses = true }] },
            ]);
        var configuration = new ConfigurationBuilder().Build();

        var policy = await DesignArtifactModelSelection.CaptureForWebPageAsync(configuration, resolver.Object, null,
            DesignArtifactOperations.Generate, default, configuredDefault: alias);

        Assert.Equal(publicModel, policy.Model);
        await Assert.ThrowsAsync<DesignArtifactModelUnavailableException>(() =>
            DesignArtifactModelSelection.CaptureForWebPageAsync(configuration, resolver.Object, alias,
                DesignArtifactOperations.Generate, default, configuredDefault: alias));
        resolver.Verify(x => x.ResolveMetadataAsync(caller, ModelTypes.Chat, alias, null, null, It.IsAny<CancellationToken>()), Times.Once);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("gpt-6.2-sol")]
    [InlineData("gpt-5.6-sol")]
    [InlineData(" gpt-6.3-astra ")]
    [InlineData("map-quick-creation-openai-gpt-6.3-astra")]
    public async Task QuickCreationKeepsThePublicModelAndSelectsItsOwnCaller(string? configured)
    {
        const string caller = AppCallerRegistry.Admin.WebHosting.QuickCreationGenerate;
        const string model = "gpt-6.3-astra";
        var selected = DesignArtifactModelSelection.QuickCreationModelFor(configured);
        Assert.Equal(model, selected);
        var resolver = new Mock<IModelResolver>(MockBehavior.Strict);
        resolver.SetupSequence(x => x.ResolveMetadataAsync(caller, ModelTypes.Chat, model, null, null, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ModelResolutionResult { Success = true, LogicalModelPublicId = model })
            .ReturnsAsync(new ModelResolutionResult { Success = true, LogicalModelPublicId = "another-model" });
        resolver.Setup(x => x.GetAvailablePoolsAsync(caller, ModelTypes.Chat, It.IsAny<CancellationToken>()))
            .ReturnsAsync([
                new AvailableModelPool { Code = "another-model", ResolutionType = "LogicalModel", IsDefault = true,
                    Models = [new PoolModelInfo { SupportsNativeResponses = true }] },
                new AvailableModelPool { Code = model, ResolutionType = "LogicalModel",
                    Models = [new PoolModelInfo { SupportsNativeResponses = true }] },
            ]);
        var config = new ConfigurationBuilder().Build();
        var policy = await DesignArtifactModelSelection.CaptureForWebPageAsync(config, resolver.Object, null,
            DesignArtifactOperations.Generate, default, configuredDefault: selected, quickCreation: true);
        foreach (var type in new[] { DesignArtifactTypes.CodeFilm, DesignArtifactTypes.WebPage })
        {
            var run = new DesignArtifactRun { ArtifactType = type, LlmRequestPolicy = policy, QuickCreation = new(),
                Operation = DesignArtifactOperations.Generate };
            Assert.Equal(caller, DesignArtifactGatewayGrantService.CallerFor(run));
            run.QuickCreation = null;
            Assert.Equal(AppCallerRegistry.Admin.WebHosting.GenerateHtml, DesignArtifactGatewayGrantService.CallerFor(run));
            var frozen = DesignArtifactModelSelection.ForRun(run, config);
            Assert.Equal(model, frozen.ForDirectGatewayClient());
            var outgoing = new System.Text.Json.Nodes.JsonObject { ["model"] = "gpt-6.3-astra", ["provider"] = "other" };
            frozen.ApplyToResponsesRequest(outgoing);
            Assert.Equal(model, outgoing["model"]!.GetValue<string>());
            Assert.False(outgoing.ContainsKey("provider"));
        }
        resolver.Verify(x => x.ResolveMetadataAsync(caller, ModelTypes.Chat, model, null, null, It.IsAny<CancellationToken>()), Times.Once);
        await Assert.ThrowsAsync<DesignArtifactModelUnavailableException>(() =>
            DesignArtifactModelSelection.CaptureForWebPageAsync(config, resolver.Object, null,
                DesignArtifactOperations.Generate, default, configuredDefault: selected, quickCreation: true));
    }

    [Theory]
    [InlineData("gpt-5.6-sol")]
    [InlineData("gpt-6.2-sol")]
    [InlineData("gpt-6.3-astra")]
    [InlineData("map-quick-creation-openai-gpt-6.3-astra")]
    public void ContinuationRestoresStandardNameWithoutTouchingTheOriginalRecord(string old)
    {
        var source = new DesignArtifactLlmRequestPolicy { Model = old, ReasoningEffort = "high", ReasoningMode = "effort" };
        var resumed = PrdAgent.Api.Controllers.Api.DesignArtifactsController.PolicyForNewAttempt(source, quickCreation: true);
        Assert.Equal(DesignArtifactModelSelection.QuickCreationDefaultModel, resumed!.Model);
        Assert.Equal("high", resumed.ReasoningEffort);
        var queued = new DesignArtifactRun { QuickCreation = new(), LlmRequestPolicy = source };
        var outgoing = DesignArtifactModelSelection.ForRun(queued, new ConfigurationBuilder().Build());
        Assert.Equal("gpt-6.3-astra", outgoing.ForDirectGatewayClient());
        Assert.Equal("gpt-6.3-astra", outgoing.ForMapClient());
        Assert.Equal(old, source.Model);
        Assert.Equal(old == "gpt-5.6-sol" ? old : "gpt-6.3-astra",
            PrdAgent.Api.Controllers.Api.DesignArtifactsController.PolicyForNewAttempt(source)!.Model);
        Assert.Same(resumed, PrdAgent.Api.Controllers.Api.DesignArtifactsController.PolicyForNewAttempt(resumed, quickCreation: true));
        if (old == "gpt-6.3-astra")
        {
            Assert.Same(source, resumed);
            return;
        }
        source.ModelPoolId = "explicit-pool";
        Assert.Throws<DesignArtifactModelUnavailableException>(() =>
            PrdAgent.Api.Controllers.Api.DesignArtifactsController.PolicyForNewAttempt(source, quickCreation: true));
    }

    [Fact]
    public async Task StartChunkResolutionBecomesAModelChunkBeforeAnyText()
    {
        var chunks = new[]
        {
            new GatewayStreamChunk
            {
                Type = GatewayChunkType.Start,
                Resolution = new GatewayModelResolution
                {
                    Success = true,
                    ActualModel = "anthropic/claude-sonnet-4-6",
                    ActualPlatformName = "OpenRouter",
                },
            },
            new GatewayStreamChunk { Type = GatewayChunkType.Thinking, Content = "想一下" },
            new GatewayStreamChunk { Type = GatewayChunkType.Text, Content = "<html>" },
        };

        var produced = await RunExecutorAsync(chunks);

        Assert.Equal(new[] { "model", "thinking", "delta" }, produced.Select(x => x.Type).ToArray());
        var model = produced[0].ResolvedModel;
        Assert.NotNull(model);
        Assert.Equal("anthropic/claude-sonnet-4-6", model!.Model);
        Assert.Equal("OpenRouter", model.Platform);
        // 内容字段同样带模型名，调用方不必解包 record 才能记日志。
        Assert.Equal("anthropic/claude-sonnet-4-6", produced[0].Content);
    }

    [Fact]
    public async Task ModelChunkIsEmittedOnceAndNeverInvented()
    {
        var produced = await RunExecutorAsync(new[]
        {
            // 解析结果缺失或模型名为空时不许编一个出来（no-rootless-tree）。
            new GatewayStreamChunk { Type = GatewayChunkType.Start },
            new GatewayStreamChunk
            {
                Type = GatewayChunkType.Start,
                Resolution = new GatewayModelResolution { Success = true, ActualModel = "   " },
            },
            new GatewayStreamChunk
            {
                Type = GatewayChunkType.Start,
                Resolution = new GatewayModelResolution { Success = true, ActualModel = "gpt-5" },
            },
            // 故障转移会再来一个 Start；面板只认第一次落定的那个，不来回跳。
            new GatewayStreamChunk
            {
                Type = GatewayChunkType.Start,
                Resolution = new GatewayModelResolution { Success = true, ActualModel = "gpt-5-mini" },
            },
            new GatewayStreamChunk { Type = GatewayChunkType.Text, Content = "<html>" },
        });

        var models = produced.Where(x => x.Type == "model").ToArray();
        var single = Assert.Single(models);
        Assert.Equal("gpt-5", single.ResolvedModel!.Model);
        // 平台名上游没给就兜底到网关，不留空字符串。
        Assert.Equal("LLM Gateway", single.ResolvedModel.Platform);
    }

    // 真验收抓到的那一条（2026-09-15）：执行器发了、SSE 也推了，但 worker 只改了内存里的 run
    // 对象，而它全程用 Update.Set 逐字段写库——于是 DTO 字段在、值恒为 null，刷新后面板空着。
    // 单测测的是「函数对不对」，落库这一步得单独钉：worker 里必须有一条把这两个字段写进去的更新。
    [Fact]
    public void WorkerPersistsTheResolvedModelInsteadOfOnlyMutatingMemory()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory != null
               && !File.Exists(Path.Combine(directory.FullName, "prd-api", "src", "PrdAgent.Api",
                   "Services", "HostedSiteEditRunWorker.cs")))
            directory = directory.Parent;
        Assert.NotNull(directory);
        var source = File.ReadAllText(Path.Combine(directory!.FullName, "prd-api", "src", "PrdAgent.Api",
            "Services", "HostedSiteEditRunWorker.cs"));
        // companion：真的读到了这个文件，否则下面几条会对着空串判绿。
        Assert.Contains("chunk.Type == \"model\"", source, StringComparison.Ordinal);

        // 这里只管「模型有没有真的落库」这件行为，不钉住某一种写法——
        // 原先断言的是 `Set(item => item.ResolvedModel` 这串字面量，随后为了补租约闸
        // 把这次写入抽成 PersistResolvedModelAsync（lambda 形参从 item 变成 x），
        // 守卫就红了，而代码其实更对了。反向锁死住实现的断言正是这种形状
        // （判据与接线纪律 形状 4a），换成行为断言。
        var branch = source.IndexOf("chunk.Type == \"model\"", StringComparison.Ordinal);
        var body = source.Substring(branch, Math.Min(1500, source.Length - branch));
        Assert.Contains("PersistResolvedModelAsync", body, StringComparison.Ordinal);

        // 落库方法确实写这两个字段（闸的判据由 DesignArtifactModelFencingTests 单独盯）。
        var persist = source.IndexOf("PersistResolvedModelAsync(\n        MongoDbContext", StringComparison.Ordinal);
        if (persist < 0)
            persist = source.IndexOf("internal static async Task<bool> PersistResolvedModelAsync", StringComparison.Ordinal);
        Assert.True(persist > 0, "找不到落库方法，模型可能又退回成只改内存");
        var persistBody = source.Substring(persist, Math.Min(1200, source.Length - persist));
        Assert.Contains("x.ResolvedModel", persistBody, StringComparison.Ordinal);
        Assert.Contains("x.ResolvedPlatform", persistBody, StringComparison.Ordinal);
    }

    private static async Task<IReadOnlyList<DesignArtifactExecutorChunk>> RunExecutorAsync(
        IReadOnlyList<GatewayStreamChunk> chunks)
    {
        var gateway = new Mock<ILlmGateway>(MockBehavior.Loose);
        gateway.Setup(x => x.StreamAsync(It.IsAny<GatewayRequest>(), It.IsAny<CancellationToken>()))
            .Returns(ToAsync(chunks));
        var accessor = new Mock<ILLMRequestContextAccessor>(MockBehavior.Loose);
        accessor.Setup(x => x.BeginScope(It.IsAny<LlmRequestContext>())).Returns(new NoopScope());
        var executor = new MapGatewayDesignArtifactExecutor(
            gateway.Object, accessor.Object, new ConfigurationBuilder().Build());
        var run = new DesignArtifactRun
        {
            UserId = "viewer-user",
            Instruction = "做一页介绍",
            LlmRequestPolicy = new DesignArtifactLlmRequestPolicy { Model = "frozen-model" },
        };
        var produced = new List<DesignArtifactExecutorChunk>();
        await foreach (var chunk in executor.ExecuteAsync(run, null, CancellationToken.None))
            produced.Add(chunk);
        // companion：执行器真的跑出了东西，否则下面的断言会对着空列表判绿。
        Assert.NotEmpty(produced);
        return produced;
    }

    private static async IAsyncEnumerable<GatewayStreamChunk> ToAsync(IReadOnlyList<GatewayStreamChunk> items)
    {
        foreach (var item in items)
        {
            await Task.Yield();
            yield return item;
        }
    }

    private sealed class NoopScope : IDisposable
    {
        public void Dispose() { }
    }
}
