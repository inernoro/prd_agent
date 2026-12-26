using System.Text.RegularExpressions;
using MongoDB.Bson;
using PrdAgent.LlmGw.Mongo;
using PrdAgent.LlmGw.Provisioning;
using PrdAgent.LlmGw.Security;

namespace PrdAgent.LlmGw.KeyLoop;

public sealed record UpstreamFailureClassification(
    string FailureKind,
    string ShortText,
    string Reason,
    string Next);

public sealed record AffectedModelCandidate(
    string ModelId,
    string ModelName,
    string? DisplayName,
    int Priority,
    long Calls7d,
    decimal? InputPricePerMillion,
    decimal? OutputPricePerMillion,
    decimal? PricePerCall,
    string? PriceCurrency,
    bool IsImageGen = false,
    bool IsEmbedding = false);

/// <summary>
/// 上游密钥闭环纯逻辑策略：失败分类、Top-10 选取与覆盖率计算、费用估算、预设能力校验、指纹可见性与审计摘要。
/// 无外部 I/O，供服务端编排与单测直接调用。
/// </summary>
public static class KeyLoopPolicy
{
    public static readonly string[] ExcludedRequestPurposes =
    [
        KeyLoopConstants.PurposeKeyVerification,
        KeyLoopConstants.PurposeModelTest,
    ];

    private static readonly Regex QuotaKeywordRegex = new(
        @"(?i)(insufficient_quota|insufficient_balance|quota_exceeded|credit balance is too low|billing_hard_limit|account_deactivated|out of credits|balance is insufficient)",
        RegexOptions.Compiled);

    private static readonly Regex AuthKeywordRegex = new(
        @"(?i)(invalid_api_key|authentication_error|invalid api key|incorrect api key|unauthori[sz]ed|invalid_authentication)",
        RegexOptions.Compiled);

    public static string? ComputeSafeFingerprint(string? plainKey)
    {
        if (string.IsNullOrWhiteSpace(plainKey)) return null;
        var fp = GwApiKeyCrypto.Fingerprint(plainKey);
        return string.IsNullOrEmpty(fp) ? null : fp;
    }

    public static string? MaskFingerprint(string? fingerprint, bool revealFingerprint)
    {
        if (!revealFingerprint || string.IsNullOrWhiteSpace(fingerprint)) return null;
        return fingerprint;
    }

    public static (string KeyStatus, string? Fingerprint) InspectEncryptedKey(
        string? encrypted,
        IConfiguration config,
        bool revealFingerprint)
    {
        if (string.IsNullOrWhiteSpace(encrypted))
            return ("missing", null);

        var res = GwApiKeyCrypto.Decrypt(encrypted, config);
        if (!res.Success)
            return ("unreadable", null);

        var fp = revealFingerprint ? ComputeSafeFingerprint(res.PlainText) : null;
        return ("ok", fp);
    }

    public static UpstreamFailureClassification ClassifyUpstreamFailure(
        int? httpStatus,
        string? upstreamErrorCode,
        string? upstreamErrorType,
        string? upstreamMessage,
        string? failureStage,
        bool forModelInvoke = false)
    {
        if (string.Equals(failureStage, "timeout", StringComparison.OrdinalIgnoreCase))
        {
            return new UpstreamFailureClassification(
                "TIMEOUT",
                "请求超时",
                "在规定时间内未收到上游响应。",
                "请检查上游地址、出口代理配置或网络连通性后重试。");
        }

        if (string.Equals(failureStage, "cancelled", StringComparison.OrdinalIgnoreCase))
        {
            return new UpstreamFailureClassification(
                "CANCELLED",
                "已取消",
                "验证请求被中断，未收到完整响应。",
                "请重新发起验证。");
        }

        if (string.Equals(failureStage, "connection", StringComparison.OrdinalIgnoreCase))
        {
            return new UpstreamFailureClassification(
                "NETWORK",
                "连接失败",
                "无法与上游建立网络连接。",
                "请确认上游域名可解析、端口可达，或到出口线路设置核对代理。");
        }

        if (string.Equals(failureStage, "bad-shape", StringComparison.OrdinalIgnoreCase))
        {
            return new UpstreamFailureClassification(
                "BAD_PAYLOAD_SHAPE",
                "响应格式异常",
                "上游返回了响应，但内容不是预期的接口 JSON 数据。",
                "请检查供应方 API 地址是否误填为网站首页或登录网关。");
        }

        var isStreamError = string.Equals(failureStage, "stream-error", StringComparison.OrdinalIgnoreCase);
        var effectiveStatus = isStreamError && httpStatus == 502 ? null : httpStatus;
        var combinedHint = $"{upstreamErrorCode} {upstreamErrorType} {upstreamMessage}";
        var is5xx = effectiveStatus is >= 500;
        var isQuota = effectiveStatus == 402 || (!is5xx && QuotaKeywordRegex.IsMatch(combinedHint));
        if (isQuota)
        {
            var codeLabel = effectiveStatus.HasValue ? $"额度不足（{effectiveStatus}）" : "额度不足";
            return new UpstreamFailureClassification(
                "QUOTA_EXHAUSTED",
                codeLabel,
                "上游账户余额不足或计费配额已耗尽。",
                "请到上游后台检查账户余额或账单状态，充值后再验证。");
        }

        if (effectiveStatus == 407)
        {
            return new UpstreamFailureClassification(
                "PROXY_AUTH_REQUIRED",
                "代理拒绝（407）",
                "出口代理要求认证或代理凭据不正确。",
                "请到出口线路设置核对代理账号与密码。");
        }

        if (effectiveStatus == 401 || (!is5xx && AuthKeywordRegex.IsMatch(combinedHint)))
        {
            return new UpstreamFailureClassification(
                "UNAUTHORIZED",
                effectiveStatus.HasValue ? $"上游拒绝（{effectiveStatus.Value}）" : "鉴权未通过",
                "上游拒绝了这把密钥：密钥不存在、格式不匹配或已被撤销。",
                "请到上游后台确认密钥是否复制完整、是否属于当前账号，再重新粘贴。");
        }

        if (effectiveStatus == 403)
        {
            return forModelInvoke
                ? new UpstreamFailureClassification(
                    "FORBIDDEN",
                    "上游拒绝（403）",
                    "这把密钥没有调用该型号的权限，或当前出口 IP 受限。",
                    "可为该型号改用专属密钥、停用该型号，或到上游后台开通权限。")
                : new UpstreamFailureClassification(
                    "FORBIDDEN",
                    "上游拒绝（403）",
                    "上游拒绝访问：密钥缺少接口调用权限或来源 IP 不在白名单中。",
                    "请到上游后台核对密钥权限范围与 IP 白名单设置。");
        }

        if (effectiveStatus == 404)
        {
            return forModelInvoke
                ? new UpstreamFailureClassification(
                    "MODEL_NOT_FOUND",
                    "型号未开通（404）",
                    "新密钥所属的项目没有开通这个型号，或上游已下线该型号标识。",
                    "可为该型号改用专属密钥、停用该型号，或到上游后台开通。")
                : new UpstreamFailureClassification(
                    "NOT_FOUND",
                    "接口不存在（404）",
                    "上游未提供此接口路径（404），API 地址可能填写有误。",
                    "请在连接设置中核对 API 地址是否指向正确的接口根路径。");
        }

        if (effectiveStatus == 429)
        {
            return new UpstreamFailureClassification(
                "RATE_LIMITED",
                "触发限流（429）",
                "触发上游速率或并发限制（429）。",
                "密钥本身通常有效，请稍后重新测试，或检查上游账号速率配额。");
        }

        if (effectiveStatus is >= 500 || isStreamError)
        {
            return new UpstreamFailureClassification(
                "UPSTREAM_ERROR",
                effectiveStatus.HasValue ? $"上游异常（{effectiveStatus.Value}）" : "流式响应异常",
                effectiveStatus.HasValue
                    ? $"上游服务端返回异常（HTTP {effectiveStatus.Value}）。"
                    : "上游流式响应中途中断或返回未分类错误。",
                "这是上游服务故障，请稍后重试。");
        }

        if (effectiveStatus is >= 400 and < 500)
        {
            return new UpstreamFailureClassification(
                "BAD_REQUEST",
                $"请求被拒（{effectiveStatus.Value}）",
                forModelInvoke
                    ? $"上游拒绝了该型号的测试请求参数或协议格式（HTTP {effectiveStatus.Value}）。"
                    : $"上游拒绝了本次请求（HTTP {effectiveStatus.Value}）。",
                forModelInvoke
                    ? "请核对该型号配置的调用协议与能力类型是否与上游一致。"
                    : "请核对上游连接地址与协议类型。");
        }

        return new UpstreamFailureClassification(
            "UPSTREAM_REJECTED",
            effectiveStatus.HasValue ? $"异常状态（{effectiveStatus.Value}）" : "调用未通过",
            "上游返回了未通过的业务响应，详情已记入脱敏响应证据。",
            "请稍后重新测试或到请求记录查看诊断信息。");
    }

    public static IReadOnlyList<AffectedModelCandidate> OrderCandidatesByUsage(
        IEnumerable<AffectedModelCandidate> candidates)
    {
        return candidates
            .OrderByDescending(x => Math.Max(0L, x.Calls7d))
            .ThenBy(x => x.Priority)
            .ThenBy(x => x.ModelName, StringComparer.OrdinalIgnoreCase)
            .ThenBy(x => x.ModelId, StringComparer.Ordinal)
            .ToList();
    }

    public static RotationPlanDto BuildRotationPlan(IReadOnlyList<AffectedModelCandidate> enabledCandidates)
    {
        var ordered = OrderCandidatesByUsage(enabledCandidates);
        var totalCalls = ordered.Sum(x => Math.Max(0L, x.Calls7d));
        var topList = ordered.Take(KeyLoopConstants.TopScopeLimit).ToList();
        var allList = ordered.Take(KeyLoopConstants.MaxRotationTestItems).ToList();

        return new RotationPlanDto
        {
            Top = BuildScopeEstimate(topList, totalCalls, isAllUncapped: false),
            All = BuildScopeEstimate(allList, totalCalls, isAllUncapped: allList.Count == ordered.Count),
        };
    }

    private static ScopeEstimateDto BuildScopeEstimate(
        IReadOnlyList<AffectedModelCandidate> selected,
        long totalAffectedCalls7d,
        bool isAllUncapped)
    {
        if (selected.Count == 0)
        {
            return new ScopeEstimateDto
            {
                Count = 0,
                CoveragePct = null,
                EstSeconds = 0,
                EstCostUsd = 0m,
                ModelNames = new List<string>(),
            };
        }

        double? coveragePct = null;
        if (totalAffectedCalls7d > 0)
        {
            if (isAllUncapped)
            {
                coveragePct = 100.0;
            }
            else
            {
                var topCalls = selected.Sum(x => Math.Max(0L, x.Calls7d));
                coveragePct = Math.Round(topCalls * 100.0 / totalAffectedCalls7d, 1, MidpointRounding.AwayFromZero);
            }
        }

        var batches = Math.Ceiling(selected.Count / (double)KeyLoopConstants.RotationConcurrency);
        var estSeconds = Math.Max(2, (int)Math.Ceiling(batches * 2.2));

        decimal? totalCost = 0m;
        foreach (var item in selected)
        {
            // 生图型号走零推理费用的模型权限探测，不触发高价出图；其余型号按最小探测计价
            if (item.IsImageGen)
            {
                continue;
            }
            var single = EstimateSingleCallCostUsd(
                item.InputPricePerMillion,
                item.OutputPricePerMillion,
                item.PricePerCall,
                item.PriceCurrency,
                estInputTokens: 16,
                estOutputTokens: item.IsEmbedding ? 0 : 8);
            if (single is null)
            {
                // 对于 embedding 型号可能只配了输入单价而没有输出单价
                if (item.IsEmbedding
                    && item.InputPricePerMillion is >= 0
                    && string.Equals(PricingPolicy.NormalizeCurrency(item.PriceCurrency), PricingPolicy.BillingCurrency, StringComparison.Ordinal))
                {
                    single = Math.Round(16 * item.InputPricePerMillion.Value / 1_000_000m, 6);
                }
                else
                {
                    totalCost = null;
                    break;
                }
            }
            totalCost += single.Value;
        }

        if (totalCost is not null)
        {
            totalCost = Math.Round(totalCost.Value, 6, MidpointRounding.AwayFromZero);
        }

        return new ScopeEstimateDto
        {
            Count = selected.Count,
            CoveragePct = coveragePct,
            EstSeconds = estSeconds,
            EstCostUsd = totalCost,
            ModelNames = selected.Select(x => x.ModelName).ToList(),
        };
    }

    public static string FormatCoverageSummary(
        string scope,
        int selectedCount,
        double? coveragePct,
        int? totalCandidateCount = null)
    {
        if (selectedCount <= 0) return "当前无启用型号";
        return scope switch
        {
            "top" when coveragePct.HasValue => $"近 7 天调用量前 {selectedCount} 的型号，占调用的 {Math.Round(coveragePct.Value)}%",
            "top" => $"前 {selectedCount} 个启用型号（近 7 天暂无调用记录）",
            "models" => $"指定的 {selectedCount} 个型号",
            _ when totalCandidateCount.HasValue && totalCandidateCount.Value > selectedCount && coveragePct.HasValue
                => $"按调用量优先的前 {selectedCount} / {totalCandidateCount.Value} 个启用型号，占调用的 {Math.Round(coveragePct.Value)}%",
            _ when totalCandidateCount.HasValue && totalCandidateCount.Value > selectedCount
                => $"按优先级前 {selectedCount} / {totalCandidateCount.Value} 个启用型号",
            _ => $"全部 {selectedCount} 个启用型号",
        };
    }

    public static decimal? EstimateSingleCallCostUsd(
        decimal? inputPricePerMillion,
        decimal? outputPricePerMillion,
        decimal? pricePerCall,
        string? currency,
        int estInputTokens,
        int estOutputTokens)
    {
        if (!PricingPolicy.IsBillable(inputPricePerMillion, outputPricePerMillion, pricePerCall, currency))
            return null;

        if (pricePerCall is not null)
            return Math.Round(Math.Max(0m, pricePerCall.Value), 6, MidpointRounding.AwayFromZero);

        var inTokens = Math.Max(0, estInputTokens);
        var outTokens = Math.Max(0, estOutputTokens);
        var usd = (inTokens * inputPricePerMillion!.Value + outTokens * outputPricePerMillion!.Value) / 1_000_000m;
        return Math.Round(Math.Max(0m, usd), 6, MidpointRounding.AwayFromZero);
    }

    public static Dictionary<string, ModelPresetEstimateDto> BuildPresetEstimates(
        decimal? inputPricePerMillion,
        decimal? outputPricePerMillion,
        decimal? pricePerCall,
        string? currency)
    {
        var specs = new (string Key, int InTok, int OutTok)[]
        {
            ("minimal", 24, 16),
            ("stream", 24, 120),
            ("tools", 120, 60),
            ("vision", 300, 80),
            ("custom", 60, 160),
        };

        var dict = new Dictionary<string, ModelPresetEstimateDto>(StringComparer.Ordinal);
        foreach (var (key, inTok, outTok) in specs)
        {
            dict[key] = new ModelPresetEstimateDto
            {
                Calls = 1,
                CostUsd = EstimateSingleCallCostUsd(inputPricePerMillion, outputPricePerMillion, pricePerCall, currency, inTok, outTok),
            };
        }
        return dict;
    }

    public static decimal? EstimateMonthlyProbeCostUsd(
        decimal? inputPricePerMillion,
        decimal? outputPricePerMillion,
        decimal? pricePerCall,
        string? currency,
        int intervalMinutes = KeyLoopConstants.DefaultVerifyIntervalMinutes)
    {
        var single = EstimateSingleCallCostUsd(inputPricePerMillion, outputPricePerMillion, pricePerCall, currency, 16, 8);
        if (single is null) return null;
        var runsPerMonth = Math.Max(1, (30 * 24 * 60) / Math.Max(1, intervalMinutes));
        return Math.Round(single.Value * runsPerMonth, 4, MidpointRounding.AwayFromZero);
    }

    public static (bool Supported, string? ErrorCode, string? ErrorMessage) ValidateModelPreset(
        BsonDocument modelDoc,
        string preset)
    {
        var normalizedPreset = (preset ?? "minimal").Trim().ToLowerInvariant();
        if (normalizedPreset is not ("minimal" or "stream" or "tools" or "vision" or "custom"))
        {
            return (false, "INVALID_PRESET", "未知的测试预设，请选择最小探测、流式对话、工具调用、图像输入或自定义。");
        }

        var modelName = modelDoc.GetStringOrEmpty("ModelName");
        var caps = ReadEnabledCapabilities(modelDoc);
        var inferred = ProviderPresets.InferCapabilities(modelName);
        var isImageGen = modelDoc.AsNullableBool("IsImageGen") == true
            || caps.Contains("image_generation") || caps.Contains("generation") || caps.Contains("text_to_image")
            || (caps.Count == 0 && inferred.Contains("image_generation"));
        var isEmbedding = caps.Contains("embedding") || (caps.Count == 0 && inferred.Contains("embedding"));
        var isRerank = caps.Contains("rerank") || (caps.Count == 0 && inferred.Contains("rerank"));
        var isAsr = caps.Contains("asr") || (caps.Count == 0 && inferred.Contains("asr"));
        var isTts = caps.Contains("tts") || (caps.Count == 0 && inferred.Contains("tts"));
        var isVideoGen = caps.Contains("video_generation") || caps.Contains("video-gen") || (caps.Count == 0 && inferred.Contains("video_generation"));
        var hasChatLike = caps.Contains("chat") || caps.Contains("code") || caps.Contains("intent") || caps.Contains("long-context") || caps.Contains("vision")
            || modelDoc.AsNullableBool("IsMain") == true || modelDoc.AsNullableBool("IsIntent") == true || modelDoc.AsNullableBool("IsVision") == true;

        if (isAsr || isTts || isVideoGen || isRerank)
        {
            return (false, "MODEL_TYPE_UNSUPPORTED", "该型号属于语音/视频/重排专用接口，不支持文本对话测试；请通过对应业务能力或供应方连通测试核验。");
        }

        if (isImageGen && !hasChatLike)
        {
            if (normalizedPreset is "tools" or "vision" or "stream")
            {
                return (false, "PRESET_UNSUPPORTED", "该型号为纯图片生成型号，不支持流式对话、工具调用或图像输入预设；请改选「最小探测」核验型号可用性。");
            }
            return (true, null, null);
        }

        if (isEmbedding && !hasChatLike)
        {
            if (normalizedPreset is "stream" or "tools" or "vision")
            {
                return (false, "PRESET_UNSUPPORTED", "向量嵌入型号不支持流式对话、工具调用或图像输入预设；请改选「最小探测」或「自定义」生成测试向量。");
            }
            return (true, null, null);
        }

        if (normalizedPreset == "vision")
        {
            var supportsVision = SupportsVisionInput(modelDoc, modelName, caps, inferred);
            if (!supportsVision)
            {
                return (false, "VISION_UNSUPPORTED", "该型号未声明图片理解（视觉）能力，无法运行图像输入测试；请改选「最小探测」或先在模型能力中开启图片理解。");
            }
        }

        return (true, null, null);
    }

    public static bool SupportsVisionInput(
        BsonDocument modelDoc,
        string modelName,
        HashSet<string>? enabledCaps = null,
        IReadOnlyList<string>? inferredCaps = null)
    {
        if (modelDoc.AsNullableBool("IsVision") == true) return true;
        var caps = enabledCaps ?? ReadEnabledCapabilities(modelDoc);
        if (caps.Contains("vision") || caps.Contains("multimodal") || caps.Contains("image_input"))
            return true;

        var inferred = inferredCaps ?? ProviderPresets.InferCapabilities(modelName);
        if (inferred.Contains("vision"))
            return true;

        var lower = modelName.ToLowerInvariant();
        if (lower.Contains("embed") || lower.Contains("whisper") || lower.Contains("tts") || lower.Contains("dall-e") || lower.Contains("rerank"))
            return false;

        // 主流原生多模态家族兜底
        return lower.Contains("gpt-4o") || lower.Contains("gpt-4.1") || lower.Contains("gpt-5")
            || lower.Contains("claude-3") || lower.Contains("claude-sonnet") || lower.Contains("claude-opus")
            || lower.Contains("gemini-1.5") || lower.Contains("gemini-2") || lower.Contains("gemini-3")
            || lower.Contains("-vl") || lower.Contains("vision") || lower.Contains("pixtral");
    }

    public static HashSet<string> ReadEnabledCapabilities(BsonDocument modelDoc)
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (!modelDoc.TryGetValue("Capabilities", out var cv) || !cv.IsBsonArray) return set;
        foreach (var item in cv.AsBsonArray)
        {
            if (item.IsBsonDocument)
            {
                var d = item.AsBsonDocument;
                if ((d.AsNullableBool("Value") ?? false) && d.AsNullableString("Type") is { Length: > 0 } t)
                    set.Add(t.Trim());
            }
            else if (item.IsString && !string.IsNullOrWhiteSpace(item.AsString))
            {
                set.Add(item.AsString.Trim());
            }
        }
        return set;
    }

    public static string? FormatRecentFailureAlert(long recentFailed1h, int? topStatusCode)
    {
        if (recentFailed1h < 3) return null;
        return topStatusCode.HasValue
            ? $"近 1 小时 {recentFailed1h} 次失败（{topStatusCode.Value}）"
            : $"近 1 小时 {recentFailed1h} 次失败";
    }

    public static string SummarizeModelAudit(BsonDocument auditDoc, bool revealFingerprint)
    {
        var action = auditDoc.GetStringOrEmpty("Action");
        var changes = auditDoc.TryGetValue("Changes", out var cv) && cv.IsBsonDocument ? cv.AsBsonDocument : new BsonDocument();

        switch (action)
        {
            case "model.create":
                return "创建并登记型号";
            case "model.claim_to_gateway":
                return "从 MAP 导入型号到网关配置";
            case "model.set_enabled":
            {
                var toEnabled = TryReadToBool(changes, "enabled");
                return toEnabled == false ? "停用型号" : toEnabled == true ? "启用型号" : "变更启用状态";
            }
            case "model.rotate_api_key":
            case "model.bulk_rotate_api_key":
            {
                if (revealFingerprint)
                {
                    var (fromFp, toFp) = ReadFingerprintTransition(changes);
                    if (!string.IsNullOrWhiteSpace(fromFp) && !string.IsNullOrWhiteSpace(toFp))
                        return $"替换模型专属密钥（{fromFp} → {toFp}）";
                    if (!string.IsNullOrWhiteSpace(toFp))
                        return $"设置模型专属密钥（{toFp}）";
                }
                return "更新模型专属密钥";
            }
            case "model.delete_api_key":
            {
                if (revealFingerprint)
                {
                    var (fromFp, _) = ReadFingerprintTransition(changes);
                    if (!string.IsNullOrWhiteSpace(fromFp))
                        return $"清除模型专属密钥（{fromFp}），恢复继承供应方密钥";
                }
                return "清除模型专属密钥，恢复继承供应方密钥";
            }
            case "model.check_api_key":
            {
                var success = auditDoc.AsNullableBool("Success") ?? false;
                if (revealFingerprint && changes.AsNullableString("candidateFingerprint") is { Length: > 0 } cfp)
                    return success ? $"验证密钥通过（{cfp}）" : $"验证密钥未通过（{cfp}）";
                return success ? "验证密钥通过" : "验证密钥未通过";
            }
            case "model.update_image_size_control":
                return "更新生图尺寸控制方式";
            case "model.capabilities.bulk_update":
                return "批量更新型号能力";
            case "model.probe.update":
            {
                var enabled = TryReadToBool(changes, "probeEnabled") ?? changes.AsNullableBool("enabled");
                return enabled == true ? "开启定时健康探测" : "关闭定时健康探测";
            }
            case "model.update":
            {
                var parts = new List<string>();
                if (changes.Contains("clearPricing") && changes.AsNullableBool("clearPricing") == true)
                    parts.Add("清空价格");
                else if (changes.Contains("inputPricePerMillion") || changes.Contains("outputPricePerMillion") || changes.Contains("pricePerCall") || changes.Contains("priceCurrency"))
                    parts.Add("更新价格");
                if (changes.Contains("name")) parts.Add("修改显示名");
                if (changes.Contains("protocol")) parts.Add("修改调用协议");
                if (changes.Contains("maxTokens") || changes.Contains("clearMaxTokens")) parts.Add("调整最大输出限制");
                if (changes.Contains("remark")) parts.Add("更新备注");
                return parts.Count > 0 ? string.Join("、", parts) : "更新型号配置";
            }
            case "model.delete":
                return "删除型号";
            default:
                return action.StartsWith("model.", StringComparison.OrdinalIgnoreCase)
                    ? $"执行型号操作（{action["model.".Length..]}）"
                    : $"配置变更（{action}）";
        }
    }

    public static (string? From, string? To) ReadFingerprintTransition(BsonDocument changes)
    {
        if (changes.TryGetValue("keyFingerprint", out var kfp))
        {
            if (kfp.IsBsonDocument)
            {
                var d = kfp.AsBsonDocument;
                return (d.AsNullableString("from"), d.AsNullableString("to"));
            }
            if (kfp.IsString)
            {
                return (null, kfp.AsString);
            }
        }
        return (changes.AsNullableString("previousFingerprint"), changes.AsNullableString("fingerprint"));
    }

    /// <summary>
    /// 聚合批量轮换测试的总费用：若已有任一成功执行（State == "ok"）的型号缺失费用（如未定价或上游未回填用量），
    /// 返回 null（未知）而非按 0 累加，避免把实际已调用但未定价的请求静默低估为免费。
    /// </summary>
    public static decimal? AggregateRotationTotalCostUsd(IEnumerable<(string State, decimal? CostUsd)> items)
    {
        decimal sum = 0m;
        foreach (var (state, cost) in items)
        {
            if (string.Equals(state, "ok", StringComparison.OrdinalIgnoreCase) && !cost.HasValue)
            {
                return null;
            }
            if (cost.HasValue)
            {
                sum += cost.Value;
            }
        }
        return Math.Round(sum, 6);
    }

    /// <summary>
    /// 转接上游（Exchange）保存的 TargetUrl 已是完整上游端点地址（可能含 {model} 占位符或 wss:// 前缀），
    /// 直接替换占位符而不再追加 /v1/chat/completions 或 /v1/messages。
    /// </summary>
    public static string ResolveExchangeInvokeUrl(string targetUrl, string upstreamModelId)
    {
        var url = (targetUrl ?? string.Empty).Trim()
            .Replace("{model}", Uri.EscapeDataString(upstreamModelId ?? string.Empty), StringComparison.Ordinal);
        if (url.StartsWith("wss://", StringComparison.OrdinalIgnoreCase))
        {
            url = "https://" + url["wss://".Length..];
        }
        return url;
    }

    private static readonly Regex MaxTokensIdentifierRegex = new(
        @"\bmax_tokens\b",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex MaxCompletionTokensIdentifierRegex = new(
        @"\bmax_completion_tokens\b",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex UnsupportedParamReasonRegex = new(
        @"\b(unsupported|unknown|unrecognized|unexpected|unpermitted|not\s+supported|not\s+allowed|not\s+permitted|extra_forbidden|additionalProperties)\b",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    /// <summary>
    /// 判断 OpenAI 兼容接口返回的 400 错误是否确实属于「当前 token 上限参数名不被该模型支持」（而非参数数值越界）：
    /// 使用词边界精确匹配参数标识符，仅当报错明确提及对侧参数名，或指出当前参数名 unsupported / unknown / unrecognized 时才翻转参数名。
    /// </summary>
    public static bool ShouldFlipOpenAiTokenParameterName(bool currentlyUsingCompletionTokens, string? upstreamReason)
    {
        if (string.IsNullOrWhiteSpace(upstreamReason))
        {
            return false;
        }

        var currentRegex = currentlyUsingCompletionTokens ? MaxCompletionTokensIdentifierRegex : MaxTokensIdentifierRegex;
        var oppositeRegex = currentlyUsingCompletionTokens ? MaxTokensIdentifierRegex : MaxCompletionTokensIdentifierRegex;

        if (oppositeRegex.IsMatch(upstreamReason))
        {
            return true;
        }

        return currentRegex.IsMatch(upstreamReason)
            && UnsupportedParamReasonRegex.IsMatch(upstreamReason);
    }

    /// <summary>
    /// OpenAI 兼容流式测试收到 400 时的精确参数降级：
    /// 仅当报错涉及 stream_options 时移除 stream_options；仅当 ShouldFlipOpenAiTokenParameterName 成立且尚未翻转过时切换 token 参数名。
    /// </summary>
    public static (bool ShouldRetry, bool NextIncludeStreamOptions, bool NextUseCompletionTokens, bool DidFlipTokenParam)
        AdaptOpenAiStreamingRetryParameters(
            bool includeStreamOptions,
            bool useCompletionTokens,
            bool canFlipTokenParam,
            string? upstreamReason)
    {
        if (string.IsNullOrWhiteSpace(upstreamReason))
        {
            return (false, includeStreamOptions, useCompletionTokens, false);
        }

        var nextStreamOpt = includeStreamOptions;
        var nextCompletionTokens = useCompletionTokens;
        var flippedToken = false;

        if (includeStreamOptions && upstreamReason.Contains("stream_options", StringComparison.OrdinalIgnoreCase))
        {
            nextStreamOpt = false;
        }

        if (canFlipTokenParam && ShouldFlipOpenAiTokenParameterName(useCompletionTokens, upstreamReason))
        {
            nextCompletionTokens = !useCompletionTokens;
            flippedToken = true;
        }

        var changed = nextStreamOpt != includeStreamOptions || nextCompletionTokens != useCompletionTokens;
        return (changed, nextStreamOpt, nextCompletionTokens, flippedToken);
    }

    /// <summary>
    /// 有界 SSE 按行读取器：在底层字节流上直接限制单行最大字节数与响应累计最大字节数，
    /// 防止恶意或异常上游发送无换行符的超长 data: 行或持续高速推流耗尽控制台 API 内存。
    /// </summary>
    public static async IAsyncEnumerable<(string? Line, bool LimitExceeded)> ReadBoundedSseLinesAsync(
        Stream stream,
        int maxLineBytes,
        int maxTotalBytes,
        [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
    {
        var chunkBuf = new byte[8192];
        using var lineBuffer = new MemoryStream(capacity: Math.Min(maxLineBytes, 4096));
        long totalRead = 0;
        var skipNextLf = false;

        while (!ct.IsCancellationRequested)
        {
            var read = await stream.ReadAsync(chunkBuf.AsMemory(0, chunkBuf.Length), ct);
            if (read <= 0)
            {
                break;
            }

            totalRead += read;
            if (totalRead > maxTotalBytes)
            {
                yield return (null, true);
                yield break;
            }

            for (var i = 0; i < read; i++)
            {
                var b = chunkBuf[i];
                if (skipNextLf)
                {
                    skipNextLf = false;
                    if (b == (byte)'\n')
                    {
                        continue;
                    }
                }

                if (b == (byte)'\r' || b == (byte)'\n')
                {
                    if (b == (byte)'\r')
                    {
                        skipNextLf = true;
                    }
                    var lineText = System.Text.Encoding.UTF8.GetString(lineBuffer.GetBuffer(), 0, (int)lineBuffer.Length);
                    lineBuffer.SetLength(0);
                    yield return (lineText, false);
                    continue;
                }

                if (lineBuffer.Length + 1 > maxLineBytes)
                {
                    yield return (null, true);
                    yield break;
                }

                lineBuffer.WriteByte(b);
            }
        }

        if (lineBuffer.Length > 0)
        {
            var tailText = System.Text.Encoding.UTF8.GetString(lineBuffer.GetBuffer(), 0, (int)lineBuffer.Length);
            yield return (tailText, false);
        }
    }

    /// <summary>
    /// 校验 GET /models/{id} 返回的 2xx 响应体确实是有效模型元数据 JSON 且标识与目标型号一致，
    /// 防止门户首页 200 HTML 或不相关 JSON 假阳性通过生图型号探测。
    /// </summary>
    public static bool TryValidateSingleModelMetadataJson(
        ReadOnlySpan<byte> bodyBytes,
        string expectedModelId,
        out bool hasBusinessError,
        out bool modelIdMismatch)
    {
        hasBusinessError = false;
        modelIdMismatch = false;
        if (bodyBytes.IsEmpty || string.IsNullOrWhiteSpace(expectedModelId))
        {
            return false;
        }

        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(bodyBytes.ToArray());
            var root = doc.RootElement;
            if (root.ValueKind != System.Text.Json.JsonValueKind.Object)
            {
                return false;
            }

            if (root.TryGetProperty("error", out var errEl)
                && errEl.ValueKind != System.Text.Json.JsonValueKind.Null
                && errEl.ValueKind != System.Text.Json.JsonValueKind.False)
            {
                hasBusinessError = true;
                return false;
            }

            var target = expectedModelId.Trim();
            var targetShort = target.Contains('/') ? target[(target.LastIndexOf('/') + 1)..] : target;

            static bool MatchesModelId(string? actualRaw, string expectedFull, string expectedShort)
            {
                if (string.IsNullOrWhiteSpace(actualRaw)) return false;
                var actual = actualRaw.Trim();
                if (string.Equals(actual, expectedFull, StringComparison.OrdinalIgnoreCase)) return true;
                var actualShort = actual.Contains('/') ? actual[(actual.LastIndexOf('/') + 1)..] : actual;
                return string.Equals(actualShort, expectedShort, StringComparison.OrdinalIgnoreCase);
            }

            if (root.TryGetProperty("id", out var idEl) && idEl.ValueKind == System.Text.Json.JsonValueKind.String)
            {
                if (MatchesModelId(idEl.GetString(), target, targetShort))
                {
                    return true;
                }
                modelIdMismatch = true;
                return false;
            }

            if (root.TryGetProperty("model", out var modelEl) && modelEl.ValueKind == System.Text.Json.JsonValueKind.String)
            {
                if (MatchesModelId(modelEl.GetString(), target, targetShort))
                {
                    return true;
                }
                modelIdMismatch = true;
                return false;
            }

            if (root.TryGetProperty("data", out var dataEl))
            {
                if (dataEl.ValueKind == System.Text.Json.JsonValueKind.Object
                    && dataEl.TryGetProperty("id", out var innerId)
                    && innerId.ValueKind == System.Text.Json.JsonValueKind.String)
                {
                    if (MatchesModelId(innerId.GetString(), target, targetShort))
                    {
                        return true;
                    }
                    modelIdMismatch = true;
                    return false;
                }

                if (dataEl.ValueKind == System.Text.Json.JsonValueKind.Array)
                {
                    foreach (var item in dataEl.EnumerateArray())
                    {
                        if (item.ValueKind == System.Text.Json.JsonValueKind.Object
                            && item.TryGetProperty("id", out var arrId)
                            && arrId.ValueKind == System.Text.Json.JsonValueKind.String
                            && MatchesModelId(arrId.GetString(), target, targetShort))
                        {
                            return true;
                        }
                    }
                    modelIdMismatch = true;
                    return false;
                }
            }

            return false;
        }
        catch (System.Text.Json.JsonException)
        {
            return false;
        }
    }

    /// <summary>
    /// 当 OpenAI 兼容网关不支持 GET /models（返回 404/405/501）时，对其发送空结构 POST /chat/completions 做零 token 鉴权探测：
    /// 仅当返回结构化 JSON 的 400/422 参数校验错误（且不含鉴权/权限/额度拒绝特征）时，判定密钥鉴权已通过。
    /// </summary>
    public static bool IsOpenAiZeroTokenAuthValidationPassed(
        int? httpStatus,
        bool jsonParseSucceeded,
        string? upstreamErrorCode,
        string? upstreamErrorType,
        string? upstreamMessage)
    {
        if (httpStatus is not (400 or 422) || !jsonParseSucceeded)
        {
            return false;
        }

        // 必须提取到了上游结构化错误字段（code/type/message 至少其一），防止空白 400 代理页误放行
        if (string.IsNullOrWhiteSpace(upstreamErrorCode)
            && string.IsNullOrWhiteSpace(upstreamErrorType)
            && string.IsNullOrWhiteSpace(upstreamMessage))
        {
            return false;
        }

        var combined = $"{upstreamErrorCode} {upstreamErrorType} {upstreamMessage}";
        if (AuthKeywordRegex.IsMatch(combined)
            || QuotaKeywordRegex.IsMatch(combined)
            || combined.Contains("permission", StringComparison.OrdinalIgnoreCase)
            || combined.Contains("forbidden", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        return true;
    }

    /// <summary>
    /// 校验 Claude 兼容网关在无 GET /v1/models 时的空结构 POST /v1/messages 响应：
    /// 1) 若返回 2xx，响应体必须是合法 Messages JSON 对象（含 type=="message" 或 content 数组，且无非空 error），防止 200 HTML 门户页或 200 错误包装假阳性通过；
    /// 2) 若返回 400/422，响应体必须是合法结构化参数错误 JSON 且不含鉴权/权限/额度拒绝特征。
    /// </summary>
    public static bool IsClaudeZeroTokenAuthValidationPassed(
        int? httpStatus,
        ReadOnlySpan<byte> bodyBytes,
        string? upstreamErrorCode,
        string? upstreamErrorType,
        string? upstreamMessage)
    {
        if (bodyBytes.IsEmpty)
        {
            return false;
        }

        var combined = $"{upstreamErrorCode} {upstreamErrorType} {upstreamMessage}";
        if (AuthKeywordRegex.IsMatch(combined)
            || QuotaKeywordRegex.IsMatch(combined)
            || combined.Contains("permission", StringComparison.OrdinalIgnoreCase)
            || combined.Contains("forbidden", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(bodyBytes.ToArray());
            var root = doc.RootElement;
            if (root.ValueKind != System.Text.Json.JsonValueKind.Object)
            {
                return false;
            }

            if (httpStatus is >= 200 and < 300)
            {
                if (root.TryGetProperty("error", out var errEl)
                    && errEl.ValueKind != System.Text.Json.JsonValueKind.Null
                    && errEl.ValueKind != System.Text.Json.JsonValueKind.False)
                {
                    return false;
                }
                if (root.TryGetProperty("errors", out var errsEl)
                    && errsEl.ValueKind != System.Text.Json.JsonValueKind.Null)
                {
                    return false;
                }
                if (root.TryGetProperty("type", out var typeEl)
                    && typeEl.ValueKind == System.Text.Json.JsonValueKind.String
                    && string.Equals(typeEl.GetString(), "error", StringComparison.OrdinalIgnoreCase))
                {
                    return false;
                }

                var isMessageType = root.TryGetProperty("type", out var msgType)
                    && msgType.ValueKind == System.Text.Json.JsonValueKind.String
                    && string.Equals(msgType.GetString(), "message", StringComparison.Ordinal);
                var hasContentArray = root.TryGetProperty("content", out var contentEl)
                    && contentEl.ValueKind == System.Text.Json.JsonValueKind.Array;
                return isMessageType || hasContentArray;
            }

            if (httpStatus is 400 or 422)
            {
                return !string.IsNullOrWhiteSpace(upstreamErrorCode)
                    || !string.IsNullOrWhiteSpace(upstreamErrorType)
                    || !string.IsNullOrWhiteSpace(upstreamMessage)
                    || root.TryGetProperty("detail", out _)
                    || root.TryGetProperty("errors", out _);
            }

            return false;
        }
        catch (System.Text.Json.JsonException)
        {
            return false;
        }
    }

    /// <summary>
    /// 根据 HTTP 状态码、传输故障阶段及脱敏快照判定证据初始归因，确保 HTTP 200 但正文含业务 error 或非 JSON 异常时不会误记为成功。
    /// </summary>
    public static UpstreamFailureClassification? EvaluateInitialEvidenceFailure(
        int? httpStatus,
        string? failureStage,
        string operation,
        RedactedSnapshotResult snapshot)
    {
        var forModelInvoke = operation.Contains(".invoke", StringComparison.OrdinalIgnoreCase)
            || operation.Contains("generateContent", StringComparison.OrdinalIgnoreCase);

        if (!httpStatus.HasValue || httpStatus.Value is < 200 or >= 300 || failureStage is not null)
        {
            return ClassifyUpstreamFailure(
                httpStatus,
                snapshot.UpstreamErrorCode,
                snapshot.UpstreamErrorType,
                snapshot.RedactedUpstreamReason,
                failureStage,
                forModelInvoke);
        }

        // HTTP 2xx 但响应快照中提取到明确业务 error（如 {"error":{"message":"Invalid key"}}）
        var hasBusinessError = (snapshot.FieldStates.TryGetValue("error", out var errState) && errState is not ("missing" or "null"))
            || !string.IsNullOrWhiteSpace(snapshot.UpstreamErrorCode)
            || !string.IsNullOrWhiteSpace(snapshot.UpstreamErrorType);
        if (hasBusinessError)
        {
            return ClassifyUpstreamFailure(
                httpStatus,
                snapshot.UpstreamErrorCode,
                snapshot.UpstreamErrorType,
                snapshot.RedactedUpstreamReason,
                failureStage: null,
                forModelInvoke);
        }

        // 非纯连通性探测的接口若返回 2xx HTML 或非 JSON 对象，直接归为响应结构异常
        var expectsJsonObject = !operation.Contains(".reach", StringComparison.OrdinalIgnoreCase)
            && !operation.Contains(".control", StringComparison.OrdinalIgnoreCase);
        if (expectsJsonObject && (!snapshot.ParseSucceeded
                || (snapshot.FieldStates.TryGetValue("$root", out var rootState) && rootState != "present:object")))
        {
            return ClassifyUpstreamFailure(httpStatus, null, null, null, "bad-shape", forModelInvoke);
        }

        return null;
    }

    private static bool? TryReadToBool(BsonDocument changes, string field)
    {
        if (!changes.TryGetValue(field, out var val)) return null;
        if (val.IsBoolean) return val.AsBoolean;
        if (val.IsBsonDocument) return val.AsBsonDocument.AsNullableBool("to");
        return null;
    }
}
