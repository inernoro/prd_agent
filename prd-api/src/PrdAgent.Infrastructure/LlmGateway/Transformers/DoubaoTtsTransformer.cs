using System.Security.Cryptography;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;

namespace PrdAgent.Infrastructure.LlmGateway.Transformers;

/// <summary>
/// 豆包 TTS HTTP Chunked/SSE V3。官方契约：
/// https://www.volcengine.com/docs/6561/1598757
/// resourceId 必须显式配置，它同时决定模型版本与计费商品，不能猜默认值。
/// 推荐 XApiKey；旧双凭据认证使用 DoubaoTts（AppID|AccessToken）。
/// </summary>
public sealed class DoubaoTtsTransformer : IRawExchangeResponseTransformer
{
    public const int MaximumAudioBytes = GatewaySpeechResponseLimits.MaxAudioBytes;
    public const int MaximumResponseBytes = 48 * 1024 * 1024;
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);
    private static readonly HashSet<int> SampleRates = [8000, 16000, 22050, 24000, 32000, 44100, 48000];

    public string TransformerType => "doubao-tts";
    public int MaxResponseBytes => MaximumResponseBytes;

    // 只读最终请求，不把路由别名写成上游型号，也不把任意请求头带入日志。
    // https://docs.volcengine.com/docs/doubao-voice/http-chunked-sse-unidirectional-streaming-v3
    // https://docs.volcengine.com/docs/doubao-voice/seed-tts-3-0-http-streaming
    internal static void RecordIdentity(HttpRequestMessage wire, Dictionary<string, object>? config, LlmProviderAttempt attempt)
    {
        if (ConfigString(config, "resourceId") == DoubaoSpeech.Resource3 &&
            wire.RequestUri is { IsAbsoluteUri: true, AbsoluteUri: DoubaoSpeech.Xiaohe3Url })
        {
            // 3.0 由 BuildSeed3 写入固定 model_id，额外透传的旧版请求头不能覆盖它。
            attempt.Model = DoubaoSpeech.Model3;
            attempt.SpeechBillingResourceId = DoubaoSpeech.Resource3;
            return;
        }

        var resource = wire.Headers.NonValidated.TryGetValues("X-Api-Resource-Id", out var ids) && ids.Count == 1
            ? ids.First() : null;
        (attempt.Model, attempt.SpeechBillingResourceId) = resource switch
        {
            "seed-tts-1.0" or "seed-tts-1.0-concurr" => ("seed-tts-1.0", resource),
            DoubaoSpeech.Resource2 => (DoubaoSpeech.Resource2, resource),
            _ => (string.Empty, string.Empty),
        };
    }

    public string? ResolveTargetUrl(string baseUrl, JsonObject standardBody, Dictionary<string, object>? config)
    {
        if (ConfigString(config, "resourceId") != DoubaoSpeech.Resource3) return null;
        // 3.0 的音色位于 URL 路径，只接受已绑定的官方线路，不从朗读稿拼接地址。
        if (RequiredString(standardBody, "voice") != DoubaoSpeech.Xiaohe3 ||
            baseUrl.TrimEnd('/') is not (DoubaoSpeech.Endpoint3 or DoubaoSpeech.Xiaohe3Url))
            throw new ArgumentException("小何3.0 的音色与服务地址不匹配，请检查配音线路。");
        return DoubaoSpeech.Xiaohe3Url;
    }

    public Dictionary<string, string>? GetExtraHeaders(Dictionary<string, object>? config)
    {
        var resourceId = ConfigString(config, "resourceId");
        if (string.IsNullOrWhiteSpace(resourceId) || resourceId.Any(char.IsControl))
            throw new ArgumentException("豆包 TTS 必须配置有效的 resourceId；资源决定模型版本与计费方式。");
        if (resourceId == DoubaoSpeech.Resource3)
            return new() { ["X-Request-Id"] = Guid.NewGuid().ToString() };
        return new Dictionary<string, string>
        {
            ["X-Api-Resource-Id"] = resourceId,
            ["X-Api-Request-Id"] = Guid.NewGuid().ToString(),
            ["X-Control-Require-Usage-Tokens-Return"] = "*",
        };
    }

    public JsonObject TransformRequest(JsonObject standardBody, Dictionary<string, object>? config)
    {
        // 在构造任何网络请求之前校验资源配置。
        _ = GetExtraHeaders(config);
        var input = RequiredString(standardBody, "input");
        var voice = RequiredString(standardBody, "voice");
        var resource = ConfigString(config, "resourceId");
        if (!DoubaoSpeech.Matches(voice, resource))
            throw new ArgumentException("音色与语音资源不匹配，请重新选择相应版本。");
        var instructions = OptionalString(standardBody, "instructions");
        if (instructions != null && (!DoubaoSpeech.SupportsDirections(voice) || string.IsNullOrWhiteSpace(instructions) || instructions.Length > 2000))
            throw new ArgumentException("当前音色不支持此表演指令，请检查音色和指令长度。");
        var format = OptionalString(standardBody, "response_format") ?? "mp3";
        // 流式 wav 会重复携带文件头，不能通过拼接分片冒充一个合法 wav。
        if (format is not ("mp3" or "ogg_opus" or "pcm"))
            throw new ArgumentException("豆包 TTS HTTP V3 支持 mp3、ogg_opus、pcm；不能直接拼接流式 wav。");
        if (resource == DoubaoSpeech.Resource3)
            return BuildSeed3(standardBody, input, format, instructions);
        if (voice == DoubaoSpeech.Xiaohe2 && standardBody["emotion"] != null)
            throw new ArgumentException("小何2.0 请使用表演指令。");
        var audio = new JsonObject { ["format"] = format };
        if (standardBody["speed"] is not null)
        {
            var speed = Number(standardBody, "speed");
            if (speed is < 0.5 or > 2)
                throw new ArgumentException("豆包 TTS 语速倍率必须在 0.5 到 2 之间。");
            // 接口使用整数百分比。先用十进制计算，避免 1.1 倍输入变成 10.000000000000009。
            audio["speech_rate"] = (int)Math.Round(((decimal)speed - 1m) * 100m, MidpointRounding.AwayFromZero);
        }
        if (standardBody["sample_rate"] is not null)
        {
            var rate = Number(standardBody, "sample_rate");
            if (rate != Math.Truncate(rate) || !SampleRates.Contains((int)rate))
                throw new ArgumentException("豆包 TTS 采样率不在支持范围内。");
            audio["sample_rate"] = (int)rate;
        }
        if (standardBody["emotion"] is not null)
            audio["emotion"] = RequiredString(standardBody, "emotion");
        if (standardBody["emotion_scale"] is not null)
        {
            if (audio["emotion"] is null)
                throw new ArgumentException("情绪强度必须与情绪一起指定。");
            var scale = Number(standardBody, "emotion_scale");
            if (scale is < 1 or > 5)
                throw new ArgumentException("豆包 TTS 情绪强度必须在 1 到 5 之间。");
            audio["emotion_scale"] = scale;
        }

        var parameters = new JsonObject { ["text"] = input, ["speaker"] = voice, ["audio_params"] = audio };
        if (instructions != null)
            parameters["additions"] = JsonSerializer.Serialize(new { context_texts = new[] { instructions } });
        return new JsonObject
        {
            ["user"] = new JsonObject { ["uid"] = ConfigString(config, "uid") ?? "map-mcp-speech" },
            ["req_params"] = parameters,
        };
    }

    // 低延迟模式在“欸，…”一类开头可能把语气词和正文连读成别的字。
    // 保留原稿，把控制标签放到短开场后的换气点；笑声等一次性声音动作仍在开头。
    private static string MarkReading(string input, DoubaoSpeech.Cue? cue)
    {
        if (cue == null) return input;
        var position = 0;
        if (cue.LowLatency && !cue.Once)
        {
            var pause = input.IndexOfAny(['，', ',', '！', '？', '。']);
            if (pause is 1 or 2 && input.Length > pause + 1 &&
                input[..pause].All(c => c is >= '一' and <= '鿿') &&
                !string.IsNullOrWhiteSpace(input[(pause + 1)..]))
                position = pause + 1;
        }
        return input.Insert(position, $"[{cue.Id}]");
    }

    private static JsonObject BuildSeed3(JsonObject body, string input, string format, string? instructions)
    {
        var rate = body["sample_rate"] == null ? format == "ogg_opus" ? 48000 : 24000 : Number(body, "sample_rate");
        var speed = body["speed"] == null ? 1 : Number(body, "speed");
        if (rate != Math.Truncate(rate) || !SampleRates.Contains((int)rate) || format == "ogg_opus" && rate != 48000 ||
            speed is < .5 or > 2 || body["emotion_scale"] != null)
            throw new ArgumentException("小何3.0 的采样率、语速或情绪参数不受支持，请调整后重试。");
        var cue = OptionalString(body, "emotion");
        var definition = cue == null ? null : DoubaoSpeech.FindCue(cue);
        if (cue != null && definition == null)
            throw new ArgumentException("请从小何3.0 的可用标签中选择一种读法。");
        var settings = new JsonObject { ["speed"] = speed, ["fidelity_boost"] = definition?.LowLatency != true };
        if (instructions != null) settings["instructions"] = new JsonArray(instructions);
        var result = new JsonObject
        {
            ["model_id"] = DoubaoSpeech.Model3,
            ["text"] = MarkReading(input, definition),
            ["enable_inline_tag"] = cue != null,
            ["voice_settings"] = settings,
            ["output_format"] = new JsonObject { ["format"] = format, ["sample_rate"] = (int)rate },
        };
        if (definition is { LowLatency: true, Once: false } && input.Any(c => c is >= '一' and <= '鿿'))
            result["language_code"] = "zh";
        return result;
    }

    public JsonObject TransformResponse(JsonObject rawResponse, Dictionary<string, object>? config)
        => throw new NotSupportedException("豆包 TTS 响应必须通过原始分片转换器处理并检查结束码。");

    public ExchangeRawResponse TransformRawResponse(
        ReadOnlyMemory<byte> rawResponse,
        string? contentType,
        JsonObject standardRequest,
        Dictionary<string, object>? config)
    {
        var audit = new JsonObject
        {
            ["protocol"] = TransformerType,
            ["received_bytes"] = rawResponse.Length,
            ["content_type"] = contentType is { Length: <= 128 } ? contentType : "[omitted]",
            ["response_sha256"] = Convert.ToHexString(SHA256.HashData(rawResponse.Span)).ToLowerInvariant(),
            ["media_omitted"] = "base64 audio and sentence text are not stored in audit",
        };
        ExchangeRawResponse Fail(string code, string message)
        {
            audit["local_error"] = code;
            audit["parsed"] ??= false;
            return new ExchangeRawResponse(false, audit.ToJsonString(), ErrorCode: code, ErrorMessage: message);
        }

        if (rawResponse.Length > MaximumResponseBytes)
        {
            audit["truncated"] = true;
            audit["truncation_reason"] = "response_byte_limit";
            return Fail("TTS_RESPONSE_TOO_LARGE", "语音服务返回内容超过上限，请缩短文本后重试。");
        }

        try
        {
            var format = OptionalString(standardRequest, "response_format") ?? "mp3";
            if (format is not ("mp3" or "ogg_opus" or "pcm"))
                return Fail("TTS_RESPONSE_FORMAT_INVALID", "语音输出格式与该上游协议不匹配。");
            using var audio = new MemoryStream();
            using var reader = new StringReader(StrictUtf8.GetString(rawResponse.Span));
            var seed3 = ConfigString(config, "resourceId") == DoubaoSpeech.Resource3;
            long? seed3Words = null;
            var ambiguousUsage = false;
            var ready = false;
            var completed = false;
            var frames = 0;
            var codes = new JsonArray();
            string? line;
            while ((line = reader.ReadLine()) is not null)
            {
                var json = line.Trim();
                if (json.Length == 0 || json.StartsWith(':') || json.StartsWith("event:", StringComparison.Ordinal)) continue;
                if (json.StartsWith("data:", StringComparison.Ordinal)) json = json[5..].TrimStart();
                if (++frames > 100_000)
                    return Fail("TTS_RESPONSE_TOO_MANY_FRAMES", "语音服务返回分片数量异常。");
                using var frame = JsonDocument.Parse(json, new JsonDocumentOptions { MaxDepth = 32 });
                var root = frame.RootElement;
                if (seed3)
                {
                    // 3.0 返回 JSONL 事件。先确认会话就绪，未收到正常结束事件时绝不返回部分音频。
                    if (completed || root.ValueKind != JsonValueKind.Object ||
                        !root.TryGetProperty("event", out var kind) || kind.ValueKind != JsonValueKind.String)
                        return Fail("TTS_RESPONSE_INVALID", "语音分片顺序异常，请先检查原任务。");
                    switch (kind.GetString())
                    {
                        case "ready" when !ready:
                            ready = true;
                            continue;
                        case "audio" when ready:
                            if (!root.TryGetProperty("audio", out var fragment) || fragment.ValueKind != JsonValueKind.String)
                                return Fail("TTS_RESPONSE_INVALID_AUDIO", "没有读到有效的音频，请检查原任务。");
                            if (!AppendChunk(audio, fragment.GetString()!))
                                return Fail("TTS_AUDIO_TOO_LARGE", "生成的音频超过保存上限，请缩短文本后重试。");
                            continue;
                        case "alignment" when ready:
                            continue;
                        case "usage" when ready:
                            ReadSeed3Usage(root);
                            continue;
                        case "final" when ready:
                            var reason = AuditSymbol(root, "reason", "provider_final_reason", audit, standardRequest);
                            completed = reason == "TTS_STREAM_FINAL_REASON_CLOSED";
                            if (!completed) return Fail("TTS_RESPONSE_INCOMPLETE", "配音未正常结束，请先核对原任务。");
                            ReadSeed3Usage(root);
                            continue;
                        case "error":
                            var denied = false;
                            if (root.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.Object)
                            {
                                denied = AuditSymbol(error, "type", "provider_error_type", audit, standardRequest) == "authorization_error";
                                AuditSymbol(error, "code", "provider_code", audit, standardRequest);
                                AuditMessage(error, audit, standardRequest);
                                audit["parsed"] = true;
                            }
                            audit["authorization_error"] = denied;
                            return denied ? Fail("TTS_RESOURCE_NOT_GRANTED", "音色尚未授权，请联系管理员检查语音服务。")
                                : Fail("TTS_UPSTREAM_FAILED", "配音服务未能生成音频，请检查原任务。");
                        default:
                            return Fail("TTS_RESPONSE_INVALID", "无法确认语音分片，请先检查原任务。");
                    }
                }
                // 鉴权拒绝使用 header 信封，与音频分片的顶层 code 不同；不能丢成解析失败。
                if (root.ValueKind == JsonValueKind.Object && root.TryGetProperty("header", out var header)
                    && header.ValueKind == JsonValueKind.Object) root = header;
                if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("code", out var codeNode)
                    || codeNode.ValueKind != JsonValueKind.Number || !codeNode.TryGetInt32(out var code))
                    return Fail("TTS_RESPONSE_INVALID", "语音服务返回了无法识别的分片。");
                if (codes.Count < 16) codes.Add(code);
                audit["provider_codes"] = codes.DeepClone();
                AuditMessage(root, audit, standardRequest);
                if (completed)
                    return Fail("TTS_RESPONSE_TRAILING_FRAME", "语音服务在结束标记后仍返回了额外内容。");
                if (code != 0 && code != 20000000)
                {
                    audit["parsed"] = true;
                    audit["provider_code"] = code;
                    if (code == 45000030)
                        return Fail("TTS_RESOURCE_NOT_GRANTED", "语音服务账户未获授权，请联系管理员恢复音色或资源授权后重试。");
                    return Fail("TTS_UPSTREAM_FAILED", "语音服务未完成生成，请检查音色、资源授权或服务额度；诊断信息已记录。");
                }
                if (root.TryGetProperty("data", out var data) && data.ValueKind != JsonValueKind.Null)
                {
                    if (data.ValueKind != JsonValueKind.String)
                        return Fail("TTS_RESPONSE_INVALID_AUDIO", "语音服务返回了无效的音频分片。");
                    if (!AppendChunk(audio, data.GetString()!))
                        return Fail("TTS_AUDIO_TOO_LARGE", "生成的音频超过保存上限，请缩短文本后重试。");
                }
                if (code == 20000000)
                {
                    completed = true;
                    if (root.TryGetProperty("usage", out var usage) && usage.ValueKind == JsonValueKind.Object
                        && usage.TryGetProperty("text_words", out var words)
                        && words.ValueKind == JsonValueKind.Number && words.TryGetInt64(out var count) && count >= 0)
                        audit["usage"] = new JsonObject { ["text_words"] = count };
                }
            }
            audit["parsed"] = true;
            audit["frames"] = frames;
            audit["audio_bytes"] = audio.Length;
            audit["completed"] = completed;
            if (!completed)
                return Fail("TTS_RESPONSE_INCOMPLETE", "语音服务连接结束，但未收到合成完成标记；请先检查原任务，避免重复生成。");
            if (audio.Length == 0)
                return Fail("TTS_RESPONSE_EMPTY", "语音服务报告完成，但未返回音频。");
            var inputText = OptionalString(standardRequest, "input");
            if (ambiguousUsage)
            {
                audit["usage_ambiguous"] = true;
            }
            else
            {
                if (seed3Words.HasValue)
                    audit["usage"] = new JsonObject { ["text_words"] = seed3Words.Value };
                if (!string.IsNullOrEmpty(inputText))
                    audit["input_chars"] = inputText.Length;
            }
            return new ExchangeRawResponse(true, audit.ToJsonString(), audio.ToArray(), format switch
            {
                "ogg_opus" => "audio/ogg",
                "pcm" => "audio/pcm",
                _ => "audio/mpeg",
            });

            // 仅接受明确报告的一份计费字数。多帧的增量或累计语义不明时不相加，不把输入长度当回执。
            void ReadSeed3Usage(JsonElement frame)
            {
                JsonElement usage;
                if (frame.TryGetProperty("usage", out var nested))
                {
                    usage = nested;
                }
                else if (frame.TryGetProperty("event", out var ev) && ev.ValueKind == JsonValueKind.String
                    && ev.GetString() == "usage")
                {
                    usage = frame;
                }
                else
                {
                    return;
                }

                if (seed3Words.HasValue || usage.ValueKind != JsonValueKind.Object)
                {
                    ambiguousUsage = true;
                    return;
                }

                long? count = null;
                foreach (var field in new[] { "text_words", "characters", "billing_chars", "char_count" })
                {
                    if (usage.TryGetProperty(field, out var words) && words.ValueKind == JsonValueKind.Number
                        && words.TryGetInt64(out var parsed) && parsed >= 0)
                    {
                        count = parsed;
                        break;
                    }
                }
                if (!count.HasValue)
                {
                    ambiguousUsage = true;
                    return;
                }
                seed3Words = count.Value;
            }
        }
        catch (JsonException)
        {
            return Fail("TTS_RESPONSE_INVALID", "语音服务返回内容无法解析；诊断信息已记录。");
        }
        catch (FormatException)
        {
            return Fail("TTS_RESPONSE_INVALID_AUDIO", "语音服务返回的音频编码无效；诊断信息已记录。");
        }
        catch (DecoderFallbackException)
        {
            return Fail("TTS_RESPONSE_INVALID", "语音服务返回内容的字符编码无效；诊断信息已记录。");
        }
    }

    private static bool AppendChunk(MemoryStream audio, string encoded)
    {
        if (encoded.Length > ((MaximumAudioBytes - audio.Length + 2) / 3) * 4) return false;
        var chunk = Convert.FromBase64String(encoded);
        if (audio.Length + chunk.Length > MaximumAudioBytes) return false;
        audio.Write(chunk);
        return true;
    }

    private static string? ConfigString(Dictionary<string, object>? config, string key)
        => config is not null && config.TryGetValue(key, out var value) ? value?.ToString()?.Trim() : null;

    private static string RequiredString(JsonObject body, string key)
        => OptionalString(body, key) is { Length: > 0 } value ? value : throw new ArgumentException($"语音请求缺少有效的 {key}。");

    private static string? OptionalString(JsonObject body, string key)
    {
        if (body[key] is null) return null;
        return body[key] is JsonValue value && value.TryGetValue<string>(out var text)
            ? text : throw new ArgumentException($"语音参数 {key} 必须是字符串。");
    }

    private static double Number(JsonObject body, string key)
        => body[key] is JsonValue value && value.GetValueKind() == JsonValueKind.Number
            && double.TryParse(value.ToJsonString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var number) && double.IsFinite(number)
            ? number : throw new ArgumentException($"语音参数 {key} 必须是有限数字。");

    // 枚举值只保留有限长度的协议标识。其他内容沿用脱敏策略，禁止记录整个事件。
    private static string? AuditSymbol(JsonElement source, string field, string key, JsonObject audit, JsonObject request)
    {
        if (!source.TryGetProperty(field, out var node) || node.ValueKind != JsonValueKind.String) return null;
        var value = node.GetString()!;
        var symbol = value.Length is > 0 and <= 80 && Regex.IsMatch(value,
            field switch
            {
                "reason" => @"\ATTS_STREAM_FINAL_REASON_[A-Z_]+\z",
                "type" => @"\A[a-z_]+_error\z",
                _ => @"\A(?:[A-Z]+(?:_[A-Z]+)+|[a-z]+(?:_[a-z]+)+|[0-9]{1,10})\z",
            }, RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100));
        audit[key] = symbol && !new[] { "input", "instructions" }.Any(k =>
            request[k] is JsonValue text && text.TryGetValue<string>(out var s) && !string.IsNullOrEmpty(s) && value.Contains(s, StringComparison.Ordinal))
            ? value : RedactMessage(value, request);
        return value;
    }

    private static void AuditMessage(JsonElement source, JsonObject audit, JsonObject request)
    {
        if (!source.TryGetProperty("message", out var msg) || msg.ValueKind != JsonValueKind.String) return;
        var message = msg.GetString() ?? string.Empty;
        audit["provider_message"] = RedactMessage(message, request);
        audit["provider_message_sha256"] = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(message))).ToLowerInvariant();
    }

    private static string RedactMessage(string message, JsonObject request)
    {
        // 上游错误可能回显朗读稿、指令或凭据。只保留有界的去标识原因和原文摘要。
        foreach (var key in new[] { "input", "instructions" })
            if (request[key] is JsonValue value && value.TryGetValue<string>(out var sensitive) && !string.IsNullOrEmpty(sensitive))
                message = message.Replace(sensitive, "[text omitted]", StringComparison.Ordinal);
        if (message.Length > 2048) message = message[..2048] + "[truncated]";
        message = Regex.Replace(message, @"(?i)(bearer\s+\S+|(?:api[_-]?key|token|secret|password)\s*[:=]\s*\S+)", "[credential omitted]", RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100));
        message = Regex.Replace(message, @"\b[^\s@]+@[^\s@]+\.[^\s@]+\b", "[email omitted]", RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100));
        message = Regex.Replace(message, @"[A-Za-z0-9_+/@.=-]{12,}|\b\d{7,}\b", "[identifier omitted]", RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100));
        return message.Length <= 240 ? message : message[..240] + "[truncated]";
    }
}
