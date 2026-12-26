using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace PrdAgent.LlmGw.KeyLoop;

public sealed record RedactedSnapshotResult(
    bool ParseSucceeded,
    string? BodySnapshot,
    int OriginalBytes,
    bool Truncated,
    string? TruncateReason,
    string? UpstreamErrorCode,
    string? UpstreamErrorType,
    string? RedactedUpstreamReason,
    Dictionary<string, string> FieldStates);

/// <summary>
/// 第三方上游响应脱敏与结构化快照提取器（遵循 .claude/rules/external-response-audit.md）。
/// 覆盖 URL 查询参数、响应头安全白名单、任意层级嵌套 JSON 对象与数组、以及自由文本中的密钥与敏感信息。
/// </summary>
public static class UpstreamEvidenceRedactor
{
    private static readonly HashSet<string> AllowedHeaderNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "x-request-id",
        "request-id",
        "openai-request-id",
        "anthropic-request-id",
        "x-amzn-requestid",
        "traceparent",
        "cf-ray",
        "retry-after",
        "date",
        "content-type",
        "server",
        "openai-processing-ms",
        "x-ratelimit-remaining-requests",
        "x-ratelimit-remaining-tokens",
        "anthropic-ratelimit-requests-remaining",
        "anthropic-ratelimit-tokens-remaining",
    };

    private static readonly HashSet<string> ExactSensitiveKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "key",
        "token",
        "auth",
        "sig",
        "pwd",
        "secret",
        "cookie",
        "cookies",
        "password",
        "authorization",
        "credential",
        "credentials",
        "signature",
    };

    private static readonly string[] SensitiveKeySubstrings =
    [
        "apikey",
        "accesstoken",
        "refreshtoken",
        "idtoken",
        "authtoken",
        "sessiontoken",
        "clientsecret",
        "privatekey",
        "secretkey",
        "signingkey",
        "setcookie",
        "xapikey",
        "xgoogapikey",
        "gatewaykey",
    ];

    private static readonly Regex AuthSchemeValueRegex = new(
        @"(?i)\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}",
        RegexOptions.Compiled);

    private static readonly Regex KnownTokenPrefixRegex = new(
        @"(?i)\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|gsk_[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,}|fw_[A-Za-z0-9_-]{12,}|gwk_[A-Za-z0-9_-]{12,}|rk-[A-Za-z0-9_-]{8,}|ak-[A-Za-z0-9_-]{8,})",
        RegexOptions.Compiled);

    private static readonly Regex KeyValuePairSecretRegex = new(
        @"(?i)(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|x-api-key|x-goog-api-key|authorization|password|secret|token)\s*([=:])\s*([""']?)([^\s""',;&}\]]{4,})\3",
        RegexOptions.Compiled);

    private static readonly Regex EmailRegex = new(
        @"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b",
        RegexOptions.Compiled);

    private const int MaxJsonDepth = 16;
    private const int MaxArrayElementsInSnapshot = 25;

    public static bool IsSensitiveKeyName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name)) return false;
        var trimmed = name.Trim();
        if (ExactSensitiveKeys.Contains(trimmed)) return true;

        var collapsed = NormalizeKeyName(trimmed);
        if (ExactSensitiveKeys.Contains(collapsed)) return true;

        foreach (var sub in SensitiveKeySubstrings)
        {
            if (collapsed.Contains(sub, StringComparison.Ordinal))
                return true;
        }
        return false;
    }

    private static string NormalizeKeyName(string key)
    {
        var sb = new StringBuilder(key.Length);
        foreach (var ch in key)
        {
            if (char.IsLetterOrDigit(ch))
                sb.Append(char.ToLowerInvariant(ch));
        }
        return sb.ToString();
    }

    public static string RedactUrl(string? rawUrl, string? activeSecret = null)
    {
        if (string.IsNullOrWhiteSpace(rawUrl)) return string.Empty;
        var trimmed = rawUrl.Trim();
        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var uri))
        {
            return RedactFreeText(trimmed, activeSecret, 512);
        }

        var authority = uri.IsDefaultPort
            ? $"{uri.Scheme}://{uri.IdnHost}"
            : $"{uri.Scheme}://{uri.IdnHost}:{uri.Port}";
        var safePath = RedactFreeText(uri.AbsolutePath, activeSecret, 512);

        if (string.IsNullOrEmpty(uri.Query) || uri.Query == "?")
        {
            return authority + safePath;
        }

        var rawQuery = uri.Query.TrimStart('?');
        var pairs = rawQuery.Split('&', StringSplitOptions.RemoveEmptyEntries);
        var safePairs = new List<string>(pairs.Length);
        foreach (var pair in pairs)
        {
            var eqIdx = pair.IndexOf('=');
            if (eqIdx < 0)
            {
                safePairs.Add(RedactFreeText(Uri.UnescapeDataString(pair), activeSecret, 128));
                continue;
            }

            var rawName = Uri.UnescapeDataString(pair[..eqIdx]);
            var rawVal = Uri.UnescapeDataString(pair[(eqIdx + 1)..]);
            var safeName = RedactFreeText(rawName, activeSecret, 64);

            if (IsSensitiveKeyName(rawName) || LooksLikeSecretValue(rawVal, activeSecret))
            {
                safePairs.Add($"{safeName}=[REDACTED]");
            }
            else
            {
                safePairs.Add($"{safeName}={RedactFreeText(rawVal, activeSecret, 128)}");
            }
        }

        return safePairs.Count == 0
            ? authority + safePath
            : $"{authority}{safePath}?{string.Join("&", safePairs)}";
    }

    public static Dictionary<string, string> RedactHeaders(HttpResponseMessage? response, string? activeSecret = null)
    {
        if (response is null) return new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        return RedactHeaders(response.Headers, response.Content?.Headers, activeSecret);
    }

    public static Dictionary<string, string> RedactHeaders(
        IEnumerable<KeyValuePair<string, IEnumerable<string>>>? responseHeaders,
        IEnumerable<KeyValuePair<string, IEnumerable<string>>>? contentHeaders,
        string? activeSecret = null)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        CopyAllowed(responseHeaders);
        CopyAllowed(contentHeaders);
        return result;

        void CopyAllowed(IEnumerable<KeyValuePair<string, IEnumerable<string>>>? source)
        {
            if (source is null) return;
            foreach (var kv in source)
            {
                if (!AllowedHeaderNames.Contains(kv.Key)) continue;
                var joined = string.Join(", ", kv.Value ?? Array.Empty<string>());
                var cleaned = new string(joined.Where(c => !char.IsControl(c)).ToArray());
                result[kv.Key.ToLowerInvariant()] = RedactFreeText(cleaned, activeSecret, 160);
            }
        }
    }

    public static string RedactFreeText(string? input, string? activeSecret = null, int maxChars = 512)
    {
        if (string.IsNullOrEmpty(input)) return string.Empty;
        var text = input;

        var secret = activeSecret?.Trim();
        if (!string.IsNullOrEmpty(secret) && secret.Length >= 4)
        {
            text = ReplaceOrdinalIgnoreCase(text, secret, "[REDACTED_KEY]");
            var escaped = Uri.EscapeDataString(secret);
            if (!string.Equals(escaped, secret, StringComparison.Ordinal))
            {
                text = ReplaceOrdinalIgnoreCase(text, escaped, "[REDACTED_KEY]");
            }
        }

        text = AuthSchemeValueRegex.Replace(text, "$1 [REDACTED]");
        text = KnownTokenPrefixRegex.Replace(text, "[REDACTED_KEY]");
        text = KeyValuePairSecretRegex.Replace(text, m => $"{m.Groups[1].Value}{m.Groups[2].Value}{m.Groups[3].Value}[REDACTED]{m.Groups[3].Value}");
        text = EmailRegex.Replace(text, "[REDACTED_EMAIL]");

        if (maxChars > 0 && text.Length > maxChars)
        {
            text = text[..maxChars] + "...(truncated)";
        }
        return text;
    }

    public static RedactedSnapshotResult BuildResponseSnapshot(
        byte[]? rawBytes,
        string? contentType,
        string? activeSecret,
        int snapshotMaxBytes = KeyLoopConstants.EvidenceSnapshotMaxBytes,
        bool preTruncated = false,
        string? expectedOperation = null)
    {
        var fieldStates = new Dictionary<string, string>(StringComparer.Ordinal);
        if (rawBytes is null || rawBytes.Length == 0)
        {
            PopulateExpectedMissingFields(fieldStates, expectedOperation);
            return new RedactedSnapshotResult(
                ParseSucceeded: false,
                BodySnapshot: null,
                OriginalBytes: 0,
                Truncated: preTruncated,
                TruncateReason: preTruncated ? "stream-omitted-or-pre-truncated" : "empty-response-body",
                UpstreamErrorCode: null,
                UpstreamErrorType: null,
                RedactedUpstreamReason: null,
                FieldStates: fieldStates);
        }

        var originalBytes = rawBytes.Length;
        string rawText;
        try
        {
            rawText = Encoding.UTF8.GetString(rawBytes);
        }
        catch
        {
            return new RedactedSnapshotResult(
                ParseSucceeded: false,
                BodySnapshot: "[binary-or-invalid-utf8-omitted]",
                OriginalBytes: originalBytes,
                Truncated: true,
                TruncateReason: "non-utf8-binary-payload",
                UpstreamErrorCode: null,
                UpstreamErrorType: null,
                RedactedUpstreamReason: null,
                FieldStates: fieldStates);
        }

        var trimmed = rawText.TrimStart();
        var looksJson = trimmed.StartsWith('{') || trimmed.StartsWith('[')
            || (contentType?.Contains("json", StringComparison.OrdinalIgnoreCase) == true);

        if (looksJson && !preTruncated)
        {
            try
            {
                using var doc = JsonDocument.Parse(rawBytes);
                ExtractFieldDiagnostics(doc.RootElement, expectedOperation, activeSecret, fieldStates,
                    out var errorCode, out var errorType, out var errorReason);

                var redactedNode = RedactJsonElement(doc.RootElement, activeSecret, depth: 0);
                var serialized = redactedNode?.ToJsonString(new JsonSerializerOptions { WriteIndented = false }) ?? "null";
                var truncated = false;
                string? truncateReason = null;
                if (Encoding.UTF8.GetByteCount(serialized) > snapshotMaxBytes)
                {
                    truncated = true;
                    truncateReason = "exceeded-snapshot-byte-limit";
                    var charLimit = Math.Max(256, snapshotMaxBytes / 2);
                    if (serialized.Length > charLimit)
                        serialized = serialized[..charLimit] + "...(truncated)";
                }

                return new RedactedSnapshotResult(
                    ParseSucceeded: true,
                    BodySnapshot: serialized,
                    OriginalBytes: originalBytes,
                    Truncated: truncated,
                    TruncateReason: truncateReason,
                    UpstreamErrorCode: errorCode,
                    UpstreamErrorType: errorType,
                    RedactedUpstreamReason: errorReason,
                    FieldStates: fieldStates);
            }
            catch (JsonException)
            {
                fieldStates["$root"] = "invalid-json";
            }
        }
        else
        {
            fieldStates["$root"] = preTruncated ? "truncated-before-parse" : "non-json-text";
        }

        PopulateExpectedMissingFields(fieldStates, expectedOperation);
        var charMax = Math.Max(256, Math.Min(2048, snapshotMaxBytes / 2));
        var safeSummary = RedactFreeText(rawText, activeSecret, charMax);
        var isTruncated = preTruncated || rawText.Length > charMax;
        var reason = preTruncated
            ? "response-exceeded-read-limit"
            : rawText.Length > charMax ? "non-json-text-truncated" : null;

        return new RedactedSnapshotResult(
            ParseSucceeded: false,
            BodySnapshot: safeSummary,
            OriginalBytes: originalBytes,
            Truncated: isTruncated,
            TruncateReason: reason,
            UpstreamErrorCode: null,
            UpstreamErrorType: null,
            RedactedUpstreamReason: safeSummary.Length > 0 ? RedactFreeText(rawText, activeSecret, 200) : null,
            FieldStates: fieldStates);
    }

    /// <summary>
    /// 构建流式 SSE 上游响应的脱敏原始帧证据快照（遵循 .claude/rules/external-response-audit.md）：
    /// BodySnapshot 保存经脱敏的真实 SSE 响应帧（超限时保留首尾关键帧以便查回流尾 error / finish_reason / [DONE]），
    /// OriginalBytes 与 ParseSucceeded 反映真实上游 SSE 字节数与帧解析结果，归一化摘要另存于 FieldStates。
    /// </summary>
    public static RedactedSnapshotResult BuildSseResponseSnapshot(
        IReadOnlyList<string> rawLines,
        int originalBytes,
        bool hitReadLimit,
        int parsedJsonFrames,
        int invalidJsonFrames,
        bool sawTermination,
        string? finishReason,
        int outputChars,
        int? inputTokens,
        int? outputTokens,
        string? upstreamErrorCode,
        string? upstreamErrorType,
        string? streamErrorMessage,
        string? activeSecret,
        int snapshotMaxBytes = KeyLoopConstants.EvidenceSnapshotMaxBytes,
        IReadOnlyList<string>? tailRawLines = null,
        int omittedMiddleLines = 0)
    {
        var fieldStates = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["$format"] = "text/event-stream",
            ["streamCompleted"] = (streamErrorMessage is null && sawTermination) ? "true" : "false",
            ["sawTermination"] = sawTermination ? "true" : "false",
            ["finishReason"] = string.IsNullOrWhiteSpace(finishReason) ? "missing" : RedactFreeText(finishReason, activeSecret, 64),
            ["parsedFrames"] = parsedJsonFrames.ToString(System.Globalization.CultureInfo.InvariantCulture),
            ["invalidFrames"] = invalidJsonFrames.ToString(System.Globalization.CultureInfo.InvariantCulture),
            ["outputChars"] = outputChars.ToString(System.Globalization.CultureInfo.InvariantCulture),
            ["inputTokens"] = inputTokens?.ToString(System.Globalization.CultureInfo.InvariantCulture) ?? "missing",
            ["outputTokens"] = outputTokens?.ToString(System.Globalization.CultureInfo.InvariantCulture) ?? "missing",
            ["error"] = string.IsNullOrWhiteSpace(streamErrorMessage) ? "missing" : "present",
        };

        var safeCode = string.IsNullOrWhiteSpace(upstreamErrorCode) ? null : RedactFreeText(upstreamErrorCode, activeSecret, 96);
        var safeType = string.IsNullOrWhiteSpace(upstreamErrorType) ? null : RedactFreeText(upstreamErrorType, activeSecret, 96);
        var safeReason = string.IsNullOrWhiteSpace(streamErrorMessage) ? null : RedactFreeText(streamErrorMessage, activeSecret, 240);

        var hasHead = rawLines is { Count: > 0 };
        var hasTail = tailRawLines is { Count: > 0 };
        if (!hasHead && !hasTail)
        {
            return new RedactedSnapshotResult(
                ParseSucceeded: false,
                BodySnapshot: null,
                OriginalBytes: Math.Max(0, originalBytes),
                Truncated: hitReadLimit,
                TruncateReason: hitReadLimit ? "response-exceeded-read-limit" : "empty-response-body",
                UpstreamErrorCode: safeCode,
                UpstreamErrorType: safeType,
                RedactedUpstreamReason: safeReason,
                FieldStates: fieldStates);
        }

        var redactedHead = new List<string>(rawLines?.Count ?? 0);
        if (rawLines is not null)
        {
            foreach (var rawLine in rawLines)
                redactedHead.Add(RedactSingleSseLine(rawLine, activeSecret));
        }

        var redactedTail = new List<string>(tailRawLines?.Count ?? 0);
        if (tailRawLines is not null)
        {
            foreach (var rawLine in tailRawLines)
                redactedTail.Add(RedactSingleSseLine(rawLine, activeSecret));
        }

        string joined;
        if (omittedMiddleLines > 0)
        {
            var headPart = string.Join("\n", redactedHead);
            var tailPart = string.Join("\n", redactedTail);
            var marker = $"...(omitted {omittedMiddleLines} SSE lines)...";
            joined = redactedHead.Count > 0 && redactedTail.Count > 0
                ? $"{headPart}\n{marker}\n{tailPart}"
                : redactedHead.Count > 0
                    ? $"{headPart}\n{marker}"
                    : $"{marker}\n{tailPart}";
        }
        else
        {
            var combinedAll = new List<string>(redactedHead.Count + redactedTail.Count);
            combinedAll.AddRange(redactedHead);
            combinedAll.AddRange(redactedTail);
            joined = string.Join("\n", combinedAll);
        }

        // 仅在真正触达流读取上限、中间丢帧或超过快照字节上限时标记截断（不把空行过滤或密钥脱敏缩短误标为截断）
        var exceedsByteCap = Encoding.UTF8.GetByteCount(joined) > snapshotMaxBytes;
        var truncated = hitReadLimit || omittedMiddleLines > 0 || exceedsByteCap;
        string? truncateReason = hitReadLimit
            ? "response-exceeded-read-limit"
            : (omittedMiddleLines > 0 || exceedsByteCap) ? "exceeded-snapshot-byte-limit" : null;

        if (exceedsByteCap)
        {
            var allSegments = new List<string>(redactedHead.Count + redactedTail.Count);
            allSegments.AddRange(redactedHead);
            var headSplitIndex = allSegments.Count;
            allSegments.AddRange(redactedTail);

            var headBudget = Math.Max(256, (snapshotMaxBytes * 2) / 3);
            var tailBudget = Math.Max(192, snapshotMaxBytes - headBudget - 64);

            var headSb = new StringBuilder();
            var headBytes = 0;
            var headIdx = 0;
            var headUpper = omittedMiddleLines > 0 ? headSplitIndex : allSegments.Count;
            while (headIdx < headUpper)
            {
                var piece = allSegments[headIdx];
                if (Encoding.UTF8.GetByteCount(piece) > headBudget)
                {
                    piece = piece[..Math.Min(piece.Length, Math.Max(64, headBudget / 2))] + "...(line-truncated)";
                }
                var lineBytes = Encoding.UTF8.GetByteCount(piece) + 1;
                if (headBytes + lineBytes > headBudget && headSb.Length > 0) break;
                if (headSb.Length > 0) headSb.Append('\n');
                headSb.Append(piece);
                headBytes += lineBytes;
                headIdx++;
            }

            var tailStack = new Stack<string>();
            var tailBytes = 0;
            var tailIdx = allSegments.Count - 1;
            var tailLower = omittedMiddleLines > 0 ? headSplitIndex : headIdx;
            while (tailIdx >= tailLower)
            {
                var piece = allSegments[tailIdx];
                if (Encoding.UTF8.GetByteCount(piece) > tailBudget)
                {
                    piece = piece[..Math.Min(piece.Length, Math.Max(64, tailBudget / 2))] + "...(line-truncated)";
                }
                var lineBytes = Encoding.UTF8.GetByteCount(piece) + 1;
                if (tailBytes + lineBytes > tailBudget && tailStack.Count > 0) break;
                tailStack.Push(piece);
                tailBytes += lineBytes;
                tailIdx--;
            }

            var extraHeadDropped = headUpper - headIdx;
            var extraTailDropped = Math.Max(0, tailIdx - tailLower + 1);
            var totalOmitted = Math.Max(0, omittedMiddleLines) + Math.Max(0, extraHeadDropped) + extraTailDropped;
            joined = tailStack.Count > 0
                ? $"{headSb}\n...(omitted {Math.Max(1, totalOmitted)} SSE lines)...\n{string.Join("\n", tailStack)}"
                : $"{headSb}\n...(truncated)";
        }

        var parseSucceeded = (parsedJsonFrames > 0 || sawTermination) && invalidJsonFrames == 0;
        return new RedactedSnapshotResult(
            ParseSucceeded: parseSucceeded,
            BodySnapshot: joined,
            OriginalBytes: Math.Max(originalBytes, 0),
            Truncated: truncated,
            TruncateReason: truncateReason,
            UpstreamErrorCode: safeCode,
            UpstreamErrorType: safeType,
            RedactedUpstreamReason: safeReason,
            FieldStates: fieldStates);
    }

    private static string RedactSingleSseLine(string line, string? activeSecret)
    {
        if (string.IsNullOrEmpty(line)) return string.Empty;
        if (line.StartsWith("data:", StringComparison.Ordinal))
        {
            var payload = line[5..].Trim();
            if (payload.Length == 0) return "data:";
            if (payload == "[DONE]") return "data: [DONE]";
            if (payload.StartsWith('{') || payload.StartsWith('['))
            {
                try
                {
                    using var doc = JsonDocument.Parse(payload);
                    var redacted = RedactJsonElement(doc.RootElement, activeSecret, depth: 0);
                    var json = redacted?.ToJsonString(new JsonSerializerOptions { WriteIndented = false }) ?? "null";
                    return $"data: {json}";
                }
                catch (JsonException)
                {
                    // 非法 JSON 帧按自由文本脱敏原样保留，便于排查上游协议异常
                }
            }
        }
        return RedactFreeText(line, activeSecret, 1024);
    }

    private static void PopulateExpectedMissingFields(Dictionary<string, string> fieldStates, string? expectedOperation)
    {
        var op = expectedOperation?.ToLowerInvariant() ?? string.Empty;
        if (op.Contains("models"))
        {
            fieldStates.TryAdd("data", "missing");
        }
        else if (op.Contains("chat") || op.Contains("invoke") || op.Contains("messages"))
        {
            fieldStates.TryAdd("choices", "missing");
            fieldStates.TryAdd("error", "missing");
        }
    }

    private static void ExtractFieldDiagnostics(
        JsonElement root,
        string? expectedOperation,
        string? activeSecret,
        Dictionary<string, string> fieldStates,
        out string? errorCode,
        out string? errorType,
        out string? errorReason)
    {
        errorCode = null;
        errorType = null;
        errorReason = null;

        if (root.ValueKind != JsonValueKind.Object)
        {
            fieldStates["$root"] = $"present:{root.ValueKind.ToString().ToLowerInvariant()}";
            PopulateExpectedMissingFields(fieldStates, expectedOperation);
            return;
        }

        fieldStates["$root"] = "present:object";
        var op = expectedOperation?.ToLowerInvariant() ?? string.Empty;
        if (op.Contains("models"))
        {
            RecordPropertyState(root, "data", JsonValueKind.Array, fieldStates);
        }
        else if (op.Contains("embed"))
        {
            RecordPropertyState(root, "data", JsonValueKind.Array, fieldStates);
            RecordPropertyState(root, "usage", JsonValueKind.Object, fieldStates);
        }
        else
        {
            RecordPropertyState(root, "id", JsonValueKind.String, fieldStates);
            RecordPropertyState(root, "choices", JsonValueKind.Array, fieldStates);
            RecordPropertyState(root, "content", JsonValueKind.Array, fieldStates);
            RecordPropertyState(root, "candidates", JsonValueKind.Array, fieldStates);
            RecordPropertyState(root, "usage", JsonValueKind.Object, fieldStates);
        }

        if (!root.TryGetProperty("error", out var errProp))
        {
            fieldStates["error"] = "missing";
            // 兼容顶层 message / code 错误格式（例如部分网关直接返回 { "code": 401, "message": "..." }）
            if (root.TryGetProperty("message", out var topMsg) && topMsg.ValueKind == JsonValueKind.String)
            {
                fieldStates["message"] = ClassifyStringState(topMsg.GetString());
                errorReason = RedactFreeText(topMsg.GetString(), activeSecret, 240);
                if (root.TryGetProperty("code", out var topCode))
                {
                    errorCode = ExtractScalarCode(topCode, activeSecret);
                }
            }
            return;
        }

        if (errProp.ValueKind == JsonValueKind.Null)
        {
            fieldStates["error"] = "null";
            return;
        }

        if (errProp.ValueKind == JsonValueKind.String)
        {
            var errStr = errProp.GetString();
            fieldStates["error"] = ClassifyStringState(errStr);
            errorReason = RedactFreeText(errStr, activeSecret, 240);
            return;
        }

        if (errProp.ValueKind != JsonValueKind.Object)
        {
            fieldStates["error"] = $"wrong-type:{errProp.ValueKind.ToString().ToLowerInvariant()}";
            return;
        }

        fieldStates["error"] = "present:object";
        errorCode = InspectErrorSubField(errProp, "code", activeSecret, fieldStates);
        errorType = InspectErrorSubField(errProp, "type", activeSecret, fieldStates)
            ?? InspectErrorSubField(errProp, "status", activeSecret, fieldStates);
        errorReason = InspectErrorMessageField(errProp, "message", activeSecret, fieldStates);
    }

    private static void RecordPropertyState(
        JsonElement obj,
        string propName,
        JsonValueKind expectedKind,
        Dictionary<string, string> fieldStates)
    {
        if (!obj.TryGetProperty(propName, out var prop))
        {
            fieldStates[propName] = "missing";
            return;
        }
        if (prop.ValueKind == JsonValueKind.Null)
        {
            fieldStates[propName] = "null";
            return;
        }
        if (prop.ValueKind == JsonValueKind.String)
        {
            var str = prop.GetString();
            if (expectedKind != JsonValueKind.String)
            {
                fieldStates[propName] = $"wrong-type:string(len={str?.Length ?? 0})";
                return;
            }
            fieldStates[propName] = ClassifyStringState(str);
            return;
        }
        if (prop.ValueKind != expectedKind)
        {
            fieldStates[propName] = $"wrong-type:{prop.ValueKind.ToString().ToLowerInvariant()}";
            return;
        }
        if (prop.ValueKind == JsonValueKind.Array)
        {
            var len = prop.GetArrayLength();
            fieldStates[propName] = len == 0 ? "empty-array" : $"present:array({len})";
            return;
        }
        fieldStates[propName] = $"present:{prop.ValueKind.ToString().ToLowerInvariant()}";
    }

    private static string ClassifyStringState(string? value)
    {
        if (value is null) return "null";
        if (value.Length == 0) return "empty";
        if (string.IsNullOrWhiteSpace(value)) return "whitespace";
        return $"present:string(len={value.Length})";
    }

    private static string? InspectErrorSubField(
        JsonElement errObj,
        string name,
        string? activeSecret,
        Dictionary<string, string> fieldStates)
    {
        var key = $"error.{name}";
        if (!errObj.TryGetProperty(name, out var prop))
        {
            fieldStates[key] = "missing";
            return null;
        }
        if (prop.ValueKind == JsonValueKind.Null)
        {
            fieldStates[key] = "null";
            return null;
        }
        if (prop.ValueKind == JsonValueKind.Number)
        {
            var raw = prop.GetRawText();
            fieldStates[key] = "present:number";
            return raw;
        }
        if (prop.ValueKind == JsonValueKind.String)
        {
            var s = prop.GetString();
            fieldStates[key] = ClassifyStringState(s);
            return string.IsNullOrWhiteSpace(s) ? null : RedactFreeText(s.Trim(), activeSecret, 96);
        }
        fieldStates[key] = $"wrong-type:{prop.ValueKind.ToString().ToLowerInvariant()}";
        return null;
    }

    private static string? InspectErrorMessageField(
        JsonElement errObj,
        string name,
        string? activeSecret,
        Dictionary<string, string> fieldStates)
    {
        var key = $"error.{name}";
        if (!errObj.TryGetProperty(name, out var prop))
        {
            fieldStates[key] = "missing";
            return null;
        }
        if (prop.ValueKind == JsonValueKind.Null)
        {
            fieldStates[key] = "null";
            return null;
        }
        if (prop.ValueKind != JsonValueKind.String)
        {
            fieldStates[key] = $"wrong-type:{prop.ValueKind.ToString().ToLowerInvariant()}";
            return null;
        }
        var s = prop.GetString();
        fieldStates[key] = ClassifyStringState(s);
        return string.IsNullOrWhiteSpace(s) ? null : RedactFreeText(s.Trim(), activeSecret, 240);
    }

    private static string? ExtractScalarCode(JsonElement el, string? activeSecret) => el.ValueKind switch
    {
        JsonValueKind.Number => el.GetRawText(),
        JsonValueKind.String => RedactFreeText(el.GetString(), activeSecret, 96),
        _ => null,
    };

    private static JsonNode? RedactJsonElement(JsonElement element, string? activeSecret, int depth)
    {
        if (depth > MaxJsonDepth)
        {
            return JsonValue.Create("[MAX_DEPTH_OMITTED]");
        }

        switch (element.ValueKind)
        {
            case JsonValueKind.Object:
            {
                var obj = new JsonObject();
                foreach (var prop in element.EnumerateObject())
                {
                    if (IsSensitiveKeyName(prop.Name))
                    {
                        var marker = prop.Value.ValueKind == JsonValueKind.String
                            ? $"[REDACTED:len={prop.Value.GetString()?.Length ?? 0}]"
                            : "[REDACTED]";
                        obj[prop.Name] = JsonValue.Create(marker);
                    }
                    else
                    {
                        obj[prop.Name] = RedactJsonElement(prop.Value, activeSecret, depth + 1);
                    }
                }
                return obj;
            }
            case JsonValueKind.Array:
            {
                var arr = new JsonArray();
                var count = 0;
                var total = element.GetArrayLength();
                foreach (var item in element.EnumerateArray())
                {
                    if (count >= MaxArrayElementsInSnapshot)
                    {
                        arr.Add(JsonValue.Create($"[...omitted {total - count} items]"));
                        break;
                    }
                    arr.Add(RedactJsonElement(item, activeSecret, depth + 1));
                    count++;
                }
                return arr;
            }
            case JsonValueKind.String:
            {
                var val = element.GetString() ?? string.Empty;
                if (LooksLikeSecretValue(val, activeSecret))
                {
                    return JsonValue.Create(RedactFreeText(val, activeSecret, 256));
                }
                return JsonValue.Create(RedactFreeText(val, activeSecret, 320));
            }
            case JsonValueKind.Number:
                return JsonNode.Parse(element.GetRawText());
            case JsonValueKind.True:
                return JsonValue.Create(true);
            case JsonValueKind.False:
                return JsonValue.Create(false);
            default:
                return null;
        }
    }

    private static bool LooksLikeSecretValue(string? value, string? activeSecret)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        if (!string.IsNullOrWhiteSpace(activeSecret)
            && activeSecret.Trim().Length >= 4
            && value.Contains(activeSecret.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return AuthSchemeValueRegex.IsMatch(value) || KnownTokenPrefixRegex.IsMatch(value);
    }

    private static string ReplaceOrdinalIgnoreCase(string input, string search, string replacement)
    {
        var idx = input.IndexOf(search, StringComparison.OrdinalIgnoreCase);
        if (idx < 0) return input;
        var sb = new StringBuilder(input.Length);
        var last = 0;
        while (idx >= 0)
        {
            sb.Append(input, last, idx - last);
            sb.Append(replacement);
            last = idx + search.Length;
            idx = input.IndexOf(search, last, StringComparison.OrdinalIgnoreCase);
        }
        sb.Append(input, last, input.Length - last);
        return sb.ToString();
    }
}
