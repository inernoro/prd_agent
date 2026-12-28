using PrdAgent.GatewayTransport;
using System.IO.Compression;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Microsoft.Extensions.Logging;
using PrdAgent.Infrastructure.LlmGateway.Asr;
using PrdAgent.Infrastructure.LlmGateway.Transformers;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.LlmGateway.Asr;

namespace PrdAgent.Infrastructure.LlmGateway;

public interface IDoubaoStreamAsrExecutor
{
    Task<StreamAsrResult> TranscribeAsync(
        string wsUrl,
        string appKey,
        string accessKey,
        byte[] audioData,
        Dictionary<string, object>? config = null,
        CancellationToken ct = default,
        bool requirePublicPinnedWebSocket = false,
        ResolvedUpstreamProxy? upstreamProxy = null);
}

/// <summary>
/// 豆包流式 ASR WebSocket 客户端
/// 实现 ByteDance 自定义二进制帧协议，通过 WebSocket 发送音频分片并接收转录结果。
///
/// 协议帧格式（4 字节 header）：
/// [version(4bit)|headerSize(4bit)] [msgType(4bit)|flags(4bit)] [serialization(4bit)|compression(4bit)] [reserved]
/// 之后跟 seq(4bytes, big-endian) + payloadSize(4bytes, big-endian) + payload(gzip)
///
/// 流程：
/// 1. WebSocket 连接 → 发送 FullClientRequest（JSON 配置）
/// 2. 循环发送 AudioOnlyRequest（PCM 音频分片）
/// 3. 最后一片标记 NEG_WITH_SEQUENCE
/// 4. 接收 ServerFullResponse 直到 is_last_package
/// </summary>
public class DoubaoStreamAsrService : IDoubaoStreamAsrExecutor
{
    private readonly ILogger<DoubaoStreamAsrService> _logger;
    private readonly ISafeOutboundWebSocketConnector? _safeWebSocketConnector;

    public DoubaoStreamAsrService(
        ILogger<DoubaoStreamAsrService> logger,
        ISafeOutboundWebSocketConnector? safeWebSocketConnector = null)
    {
        _logger = logger;
        _safeWebSocketConnector = safeWebSocketConnector;
    }

    // ═══════════════════════════════════════════════════════════
    // 协议常量
    // ═══════════════════════════════════════════════════════════

    private static class ProtocolVersion { public const byte V1 = 0b0001; }

    private static class MessageType
    {
        public const byte ClientFullRequest = 0b0001;
        public const byte ClientAudioOnlyRequest = 0b0010;
        public const byte ServerFullResponse = 0b1001;
        public const byte ServerErrorResponse = 0b1111;
    }

    private static class MsgFlags
    {
        public const byte PosSequence = 0b0001;
        public const byte NegSequence = 0b0010;
        public const byte NegWithSequence = 0b0011;
    }

    private static class Serialization { public const byte Json = 0b0001; }
    private static class Compression { public const byte Gzip = 0b0001; }

    // ═══════════════════════════════════════════════════════════
    // 公共方法
    // ═══════════════════════════════════════════════════════════

    /// <summary>
    /// 执行流式 ASR 转录
    /// </summary>
    /// <param name="wsUrl">WebSocket URL (wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream)</param>
    /// <param name="appKey">豆包 App Key</param>
    /// <param name="accessKey">豆包 Access Key</param>
    /// <param name="audioData">音频文件原始字节（WAV 或其他格式，非 WAV 会尝试解析为 raw PCM）</param>
    /// <param name="config">额外配置</param>
    /// <param name="ct">取消令牌</param>
    /// <returns>完整的转录结果（所有响应合并）</returns>
    public async Task<StreamAsrResult> TranscribeAsync(
        string wsUrl,
        string appKey,
        string accessKey,
        byte[] audioData,
        Dictionary<string, object>? config = null,
        CancellationToken ct = default,
        bool requirePublicPinnedWebSocket = false,
        ResolvedUpstreamProxy? upstreamProxy = null)
    {
        var result = new StreamAsrResult();
        var diag = InitializeDiagnostic(result, wsUrl, appKey, accessKey, config);
        var segmentDurationMs = 200;
        var sampleRate = 16000;

        // 统一转换策略：
        // 1. 标准 16bit WAV → 直接解析 PCM（最快）
        // 2. 非标准 WAV（24bit 等）或非 WAV → ffmpeg 转 16kHz/1ch/16bit WAV
        // 3. 任何解析失败 → ffmpeg 兜底
        byte[] pcmData;
        int channels = 1, bitsPerSample = 16, actualRate = sampleRate;
        var needFfmpeg = false;

        if (IsWavFile(audioData))
        {
            try
            {
                var wavInfo = ReadWavInfo(audioData);
                if (wavInfo.BitsPerSample != 16 || wavInfo.PcmData.Length == 0)
                {
                    // 非 16bit WAV（如 24bit）或空数据 → ffmpeg 转换
                    _logger.LogInformation("[DoubaoStreamAsr] WAV 非标准格式 (bits={Bits}, pcm={Len}), 走 ffmpeg",
                        wavInfo.BitsPerSample, wavInfo.PcmData.Length);
                    needFfmpeg = true;
                }
                else
                {
                    channels = wavInfo.Channels;
                    bitsPerSample = wavInfo.BitsPerSample;
                    actualRate = wavInfo.SampleRate;
                    pcmData = wavInfo.PcmData;
                    _logger.LogInformation("[DoubaoStreamAsr] WAV 解析: channels={Ch}, bits={Bits}, rate={Rate}, pcm={PcmLen}bytes",
                        channels, bitsPerSample, actualRate, pcmData.Length);
                    goto wavParsed;
                }
            }
            catch (Exception ex)
            {
                // WAV 头损坏/截断 → ffmpeg 兜底
                _logger.LogWarning(ex, "[DoubaoStreamAsr] WAV 解析失败, 走 ffmpeg 兜底");
                needFfmpeg = true;
            }
        }
        else
        {
            needFfmpeg = true;
        }

        // ffmpeg 转换路径
        if (needFfmpeg)
        {
            _logger.LogInformation("[DoubaoStreamAsr] 使用 ffmpeg 转换, input={Size}bytes", audioData.Length);
            var convertedWav = await ConvertToWavWithFfmpeg(audioData);
            if (convertedWav == null)
            {
                result.Error = "音频格式转换失败：不支持的格式或文件已损坏";
                return result;
            }
            try
            {
                var wavInfo = ReadWavInfo(convertedWav);
                channels = wavInfo.Channels;
                bitsPerSample = wavInfo.BitsPerSample;
                actualRate = wavInfo.SampleRate;
                pcmData = wavInfo.PcmData;
                _logger.LogInformation("[DoubaoStreamAsr] ffmpeg 转换完成: channels={Ch}, bits={Bits}, rate={Rate}, pcm={PcmLen}bytes",
                    channels, bitsPerSample, actualRate, pcmData.Length);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "[DoubaoStreamAsr] ffmpeg 输出 WAV 解析失败");
                result.Error = $"音频处理失败: {ex.Message}";
                return result;
            }
        }
        else
        {
            // 不会走到这里，编译器需要
            result.Error = "未知音频处理错误";
            return result;
        }
        wavParsed:

        // 豆包 WebSocket ASR 要求 16kHz 单声道 16bit PCM，需要重采样
        const int targetRate = 16000;
        const int targetChannels = 1;
        if (actualRate != targetRate || channels != targetChannels)
        {
            pcmData = ResamplePcm(pcmData, channels, bitsPerSample, actualRate, targetChannels, targetRate);
            _logger.LogInformation("[DoubaoStreamAsr] PCM 重采样: {SrcRate}Hz/{SrcCh}ch → {DstRate}Hz/{DstCh}ch, 新大小={Len}bytes",
                actualRate, channels, targetRate, targetChannels, pcmData.Length);
            channels = targetChannels;
            actualRate = targetRate;
        }

        // 计算分片大小
        var bytesPerSec = channels * (bitsPerSample / 8) * actualRate;
        var segmentSize = bytesPerSec * segmentDurationMs / 1000;
        if (segmentSize <= 0) segmentSize = 3200;

        // 分片
        var segments = SplitAudio(pcmData, segmentSize);
        _logger.LogInformation("[DoubaoStreamAsr] 音频分片: {Count} 片, 每片 {Size} bytes", segments.Count, segmentSize);

        diag.Audio = new AsrAudioInfo
        {
            Channels = channels,
            BitsPerSample = bitsPerSample,
            SampleRate = actualRate,
            PcmBytes = pcmData.Length,
            SegmentCount = segments.Count,
        };

        // 构建认证头（支持双Key和单Key两种模式）
        var headers = new Dictionary<string, string>
        {
            ["X-Api-Resource-Id"] = diag.ResourceId!,
            ["X-Api-Request-Id"] = diag.RequestId!,
        };

        if (!string.IsNullOrEmpty(appKey))
        {
            // 双Key模式：X-Api-App-Key + X-Api-Access-Key
            headers["X-Api-App-Key"] = appKey;
            headers["X-Api-Access-Key"] = accessKey;
        }
        else
        {
            // 单Key模式：x-api-key
            headers["x-api-key"] = accessKey;
        }

        using var ws = new ClientWebSocket();
        foreach (var (key, value) in headers)
            ws.Options.SetRequestHeader(key, value);
        IDisposable? safeTransport = null;

        try
        {
            // 1. 连接
            safeTransport = await ConnectUpstreamAsync(ws, wsUrl, requirePublicPinnedWebSocket, upstreamProxy, ct);
            _logger.LogInformation("[DoubaoStreamAsr] WebSocket 已连接: {Url}", wsUrl);

            var seq = 1;

            // 2. 发送 FullClientRequest
            var fullRequest = BuildFullClientRequest(seq, channels, bitsPerSample, actualRate, config);
            await ws.SendAsync(new ArraySegment<byte>(fullRequest), WebSocketMessageType.Binary, true, ct);
            result.RecognitionRequestSent = true;
            _logger.LogInformation("[DoubaoStreamAsr] 已发送 FullClientRequest, seq={Seq}", seq);
            seq++;

            // 接收 FullClientRequest 的响应
            var initResp = await ReceiveOneAsync(ws, ct);
            _logger.LogInformation("[DoubaoStreamAsr] 初始响应: code={Code}, seq={Seq}, last={Last}, hasPayload={HasPayload}, payload={Payload}",
                initResp.Code, initResp.PayloadSequence, initResp.IsLastPackage, initResp.PayloadMsg != null,
                initResp.PayloadMsg?.ToString()?.Substring(0, Math.Min(initResp.PayloadMsg?.ToString()?.Length ?? 0, 300)) ?? "null");
            if (initResp.Code != 0)
            {
                result.Error = $"初始化失败: code={initResp.Code}";
                diag.RawErrorChain = $"ServerFullResponse code={initResp.Code}";
                diag.FriendlyError = $"ASR 初始化失败，服务端返回业务错误码 {initResp.Code}。requestId={diag.RequestId}";
                return result;
            }

            // 3. 发送音频分片（独立 seq 变量避免并发问题）
            var sendSeq = seq;
            var sendTask = Task.Run(async () =>
            {
                for (var i = 0; i < segments.Count; i++)
                {
                    var isLast = i == segments.Count - 1;
                    var audioRequest = BuildAudioOnlyRequest(sendSeq, segments[i], isLast);
                    await ws.SendAsync(new ArraySegment<byte>(audioRequest), WebSocketMessageType.Binary, true, CancellationToken.None);
                    _logger.LogDebug("[DoubaoStreamAsr] 发送分片 {Idx}/{Total}, seq={Seq}, last={Last}, size={Size}",
                        i + 1, segments.Count, sendSeq, isLast, segments[i].Length);

                    if (!isLast)
                    {
                        sendSeq++;
                        await Task.Delay(segmentDurationMs, CancellationToken.None);
                    }
                }
                _logger.LogInformation("[DoubaoStreamAsr] 所有音频分片已发送, 最终 seq={Seq}", sendSeq);
            }, CancellationToken.None);

            // 4. 持续接收响应直到最后一个包
            var responses = new List<AsrResponseFrame>();
            var recvTimeout = TimeSpan.FromSeconds(120);
            var recvDeadline = DateTime.UtcNow + recvTimeout;
            while (DateTime.UtcNow < recvDeadline)
            {
                try
                {
                    var resp = await ReceiveOneAsync(ws, CancellationToken.None);
                    responses.Add(resp);

                    _logger.LogInformation("[DoubaoStreamAsr] 收到响应帧: seq={Seq}, last={Last}, code={Code}, hasPayload={HasPayload}",
                        resp.PayloadSequence, resp.IsLastPackage, resp.Code, resp.PayloadMsg != null);

                    if (resp.IsLastPackage || resp.Code != 0)
                        break;
                }
                catch (WebSocketException ex)
                {
                    _logger.LogWarning(ex, "[DoubaoStreamAsr] WebSocket 接收异常, state={State}", ws.State);
                    break;
                }
            }

            await sendTask;

            // 5. 合并结果
            result.Responses = responses;
            result.Success = responses.All(r => r.Code == 0);
            (result.FullText, result.Segments) = ExtractFinalSnapshot(responses);

            if (!result.Success)
            {
                var firstErrCode = responses.FirstOrDefault(r => r.Code != 0)?.Code ?? 0;
                diag.RawErrorChain = $"ServerErrorResponse code={firstErrCode}";
                diag.FriendlyError = $"ASR 服务返回业务错误码 {firstErrCode}。requestId={diag.RequestId}";
                result.Error ??= diag.FriendlyError;
            }

            _logger.LogInformation("[DoubaoStreamAsr] 转录完成, text_length={Len}, segments={SegCount}",
                result.FullText.Length, result.Segments.Count);
        }
        catch (WebSocketException wsEx)
        {
            FillHandshakeDiagnostic(diag, wsEx);
            _logger.LogError(wsEx,
                "[DoubaoStreamAsr] 握手/通信异常: status={Status} chain={Chain}",
                diag.HandshakeStatusCode, diag.RawErrorChain);
            result.Error = diag.FriendlyError ?? wsEx.Message;
        }
        catch (Exception ex)
        {
            diag.RawErrorChain = BuildExceptionChain(ex);
            diag.FriendlyError = $"ASR 调用异常: {ex.Message}";
            _logger.LogError(ex, "[DoubaoStreamAsr] 转录失败");
            result.Error = ex.Message;
        }
        finally
        {
            if (ws.State == WebSocketState.Open)
            {
                try { await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None); }
                catch { /* ignore close errors */ }
            }
            safeTransport?.Dispose();
        }

        return result;
    }

    /// <summary>
    /// 带回调的流式 ASR 转录（SSE 实时推送用）
    /// 每个阶段、每帧结果都通过回调通知调用方
    /// </summary>
    public async Task<StreamAsrResult> TranscribeWithCallbackAsync(
        string wsUrl, string appKey, string accessKey, byte[] audioData,
        Dictionary<string, object>? config = null,
        Func<string, string, Task>? onStage = null,
        Func<int, int, Task>? onProgress = null,
        Func<int, string, bool, Task>? onFrame = null,
        CancellationToken ct = default)
    {
        var result = new StreamAsrResult();
        if (audioData == null || audioData.Length == 0)
        {
            result.Error = "音频数据为空";
            return result;
        }
        // 诊断信息：从入参立即捕获，握手前/握手中/握手后逐步补充
        var diag = result.Diagnostic;
        diag.WsUrl = wsUrl;
        diag.ResourceId = (config?.GetValueOrDefault("resourceId")?.ToString()) ?? "volc.bigasr.sauc.duration";
        diag.RequestId = Guid.NewGuid().ToString();
        diag.AppKeyPreview = MaskSecret(appKey);
        diag.AccessKeyPreview = MaskSecret(accessKey);
        diag.AuthMode = !string.IsNullOrEmpty(appKey) ? "双Key (X-Api-App-Key + X-Api-Access-Key)"
                       : !string.IsNullOrEmpty(accessKey) ? "单Key (x-api-key)"
                       : "无密钥（必然 401）";
        diag.WscatCommand = BuildWscatCommand(wsUrl, appKey, accessKey, diag.ResourceId, diag.RequestId);

        _logger.LogInformation(
            "[DoubaoStreamAsr] 入参: url={Url} resourceId={ResId} requestId={ReqId} " +
            "authMode={Mode} appKey={AppKey} accessKey={AccessKey} audio={Bytes}B",
            diag.WsUrl, diag.ResourceId, diag.RequestId, diag.AuthMode,
            diag.AppKeyPreview, diag.AccessKeyPreview, audioData.Length);

        // 音频预处理（复用 TranscribeAsync 的逻辑）
        byte[] pcmData;
        int channels = 1, bitsPerSample = 16, actualRate = 16000;

        if (onStage != null) await onStage("converting", "音频格式检测与转换...");

        if (IsWavFile(audioData))
        {
            try
            {
                var wavInfo = ReadWavInfo(audioData);
                if (wavInfo.BitsPerSample != 16 || wavInfo.PcmData.Length == 0)
                {
                    if (onStage != null) await onStage("converting", "非标准 WAV, ffmpeg 转换中...");
                    var converted = await ConvertToWavWithFfmpeg(audioData);
                    if (converted == null) { result.Error = "音频格式转换失败"; return result; }
                    wavInfo = ReadWavInfo(converted);
                }
                channels = wavInfo.Channels; bitsPerSample = wavInfo.BitsPerSample;
                actualRate = wavInfo.SampleRate; pcmData = wavInfo.PcmData;
            }
            catch
            {
                if (onStage != null) await onStage("converting", "WAV 解析失败, ffmpeg 兜底转换...");
                var converted = await ConvertToWavWithFfmpeg(audioData);
                if (converted == null) { result.Error = "音频格式转换失败"; return result; }
                var wi = ReadWavInfo(converted);
                channels = wi.Channels; bitsPerSample = wi.BitsPerSample;
                actualRate = wi.SampleRate; pcmData = wi.PcmData;
            }
        }
        else
        {
            if (onStage != null) await onStage("converting", "非 WAV 格式, ffmpeg 转换中...");
            var converted = await ConvertToWavWithFfmpeg(audioData);
            if (converted == null) { result.Error = "音频格式转换失败"; return result; }
            var wi = ReadWavInfo(converted);
            channels = wi.Channels; bitsPerSample = wi.BitsPerSample;
            actualRate = wi.SampleRate; pcmData = wi.PcmData;
        }

        // 重采样
        const int targetRate = 16000; const int targetCh = 1;
        if (actualRate != targetRate || channels != targetCh)
        {
            pcmData = ResamplePcm(pcmData, channels, bitsPerSample, actualRate, targetCh, targetRate);
            channels = targetCh; actualRate = targetRate;
        }

        if (onStage != null) await onStage("converted", $"音频就绪: {pcmData.Length / 1024}KB, 16kHz/1ch");

        // 分片
        var segDurMs = 200;
        var bytesPerSec = channels * (bitsPerSample / 8) * actualRate;
        var segSize = bytesPerSec * segDurMs / 1000;
        if (segSize <= 0) segSize = 3200;
        var segments = SplitAudio(pcmData, segSize);

        // 补全诊断中的音频信息
        diag.Audio = new AsrAudioInfo
        {
            Channels = channels,
            BitsPerSample = bitsPerSample,
            SampleRate = actualRate,
            PcmBytes = pcmData.Length,
            SegmentCount = segments.Count,
        };

        // WebSocket
        var headers = new Dictionary<string, string>
        {
            ["X-Api-Resource-Id"] = diag.ResourceId!,
            ["X-Api-Request-Id"] = diag.RequestId!,
        };
        if (!string.IsNullOrEmpty(appKey))
        {
            headers["X-Api-App-Key"] = appKey;
            headers["X-Api-Access-Key"] = accessKey;
        }
        else
        {
            headers["x-api-key"] = accessKey;
        }

        using var ws = new System.Net.WebSockets.ClientWebSocket();
        foreach (var (key, value) in headers) ws.Options.SetRequestHeader(key, value);

        try
        {
            if (onStage != null) await onStage("connecting", $"连接 {wsUrl}...");
            await ws.ConnectAsync(new Uri(wsUrl), ct);

            var seq = 1;
            var fullReq = BuildFullClientRequest(seq, channels, bitsPerSample, actualRate, config);
            await ws.SendAsync(new ArraySegment<byte>(fullReq), System.Net.WebSockets.WebSocketMessageType.Binary, true, ct);
            seq++;
            var initResp = await ReceiveOneAsync(ws, ct);
            if (initResp.Code != 0) { result.Error = $"初始化失败: code={initResp.Code}"; return result; }

            if (onStage != null) await onStage("sending", $"开始发送 {segments.Count} 个音频分片...");

            // 并发发送 + 接收
            var sendSeq = seq;
            var sendTask = Task.Run(async () =>
            {
                for (var i = 0; i < segments.Count; i++)
                {
                    var isLast = i == segments.Count - 1;
                    var audioReq = BuildAudioOnlyRequest(sendSeq, segments[i], isLast);
                    await ws.SendAsync(new ArraySegment<byte>(audioReq), System.Net.WebSockets.WebSocketMessageType.Binary, true, CancellationToken.None);
                    if (onProgress != null) await onProgress(i + 1, segments.Count);
                    if (!isLast) { sendSeq++; await Task.Delay(segDurMs, CancellationToken.None); }
                }
            }, CancellationToken.None);

            var responses = new List<AsrResponseFrame>();
            var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(120);
            while (DateTime.UtcNow < deadline)
            {
                try
                {
                    var resp = await ReceiveOneAsync(ws, CancellationToken.None);
                    responses.Add(resp);
                    var frameText = ExtractTextFromPayload(resp);
                    if (onFrame != null) await onFrame(resp.PayloadSequence, frameText, resp.IsLastPackage);
                    if (resp.IsLastPackage || resp.Code != 0) break;
                }
                catch (System.Net.WebSockets.WebSocketException) { break; }
            }

            await sendTask;

            result.Responses = responses;
            result.Success = responses.All(r => r.Code == 0);
            (result.FullText, result.Segments) = ExtractFinalSnapshot(responses);

            if (!result.Success)
            {
                var firstErrCode = responses.FirstOrDefault(r => r.Code != 0)?.Code ?? 0;
                diag.RawErrorChain = $"ServerErrorResponse code={firstErrCode}";
                diag.FriendlyError = $"ASR 服务返回业务错误码 {firstErrCode}。常见原因:\n" +
                    "  1. 音频时长超过套餐配额\n" +
                    "  2. 音频质量过低（采样率/编码不支持）\n" +
                    "  3. resourceId 未启用大模型流式版本\n" +
                    $"详见返回帧: requestId={diag.RequestId}";
                result.Error ??= diag.FriendlyError;
            }
        }
        catch (System.Net.WebSockets.WebSocketException wsEx)
        {
            FillHandshakeDiagnostic(diag, wsEx);
            _logger.LogError(wsEx,
                "[DoubaoStreamAsr] 握手/通信异常: status={Status} chain={Chain}",
                diag.HandshakeStatusCode, diag.RawErrorChain);
            result.Error = diag.FriendlyError ?? wsEx.Message;
        }
        catch (Exception ex)
        {
            diag.RawErrorChain = BuildExceptionChain(ex);
            diag.FriendlyError = $"ASR 调用异常: {ex.Message}";
            _logger.LogError(ex, "[DoubaoStreamAsr] 非握手异常");
            result.Error = ex.Message;
        }
        finally
        {
            if (ws.State == System.Net.WebSockets.WebSocketState.Open)
            {
                try { await ws.CloseAsync(System.Net.WebSockets.WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None); }
                catch { /* ignore */ }
            }
        }

        return result;
    }

    /// <summary>
    /// 直接消费浏览器持续产生的 PCM16 帧并实时返回识别快照。
    /// 与 <see cref="TranscribeWithCallbackAsync"/> 的区别是：本方法不会先等待完整音频，
    /// 也不会人为按音频时长延迟发送；输入帧到达后立即交给上游。
    /// </summary>
    public async Task<LiveAsrSessionResult> TranscribeLivePcmAsync(
        string wsUrl,
        string appKey,
        string accessKey,
        ChannelReader<LiveAsrAudioFrame> frames,
        Func<LiveAsrEvent, Task> emit,
        string? provider,
        int attempt,
        int totalAttempts,
        Dictionary<string, object>? config = null,
        CancellationToken ct = default,
        bool requirePublicPinnedWebSocket = false,
        ResolvedUpstreamProxy? upstreamProxy = null,
        bool allowPrivateProxy = false)
    {
        var resourceId = config?.GetValueOrDefault("resourceId")?.ToString()
            ?? "volc.bigasr.sauc.duration";
        var requestId = Guid.NewGuid().ToString();
        var headers = new Dictionary<string, string>
        {
            ["X-Api-Resource-Id"] = resourceId,
            ["X-Api-Request-Id"] = requestId,
        };
        if (!string.IsNullOrWhiteSpace(appKey))
        {
            headers["X-Api-App-Key"] = appKey;
            headers["X-Api-Access-Key"] = accessKey;
        }
        else
        {
            headers["x-api-key"] = accessKey;
        }

        using var ws = new ClientWebSocket();
        foreach (var (key, value) in headers)
            ws.Options.SetRequestHeader(key, value);

        IDisposable? safeTransport = null;
        long latestAudioSequence = 0;
        long consumedAudioFrames = 0;
        string? model = null;
        var latestText = string.Empty;
        try
        {
            using var setupCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            setupCts.CancelAfter(TimeSpan.FromSeconds(15));
            safeTransport = await ConnectUpstreamAsync(ws, wsUrl, requirePublicPinnedWebSocket, upstreamProxy, setupCts.Token, allowPrivateProxy);

            var protocolSequence = 1;
            var fullRequest = BuildFullClientRequest(protocolSequence, channels: 1, bits: 16, rate: 16000, config);
            await ws.SendAsync(fullRequest, WebSocketMessageType.Binary, endOfMessage: true, setupCts.Token);
            model = DoubaoAsrTransformer.ModelName;
            var init = await ReceiveOneAsync(ws, setupCts.Token);
            if (init.Code != 0)
                throw new InvalidOperationException($"ASR 初始化失败: code={init.Code}");

            await emit(new LiveAsrEvent
            {
                Type = LiveAsrEventTypes.Ready,
                Message = totalAttempts > 1
                    ? $"实时转写已连接（方案 {attempt}/{totalAttempts}）"
                    : "实时转写已连接",
                Provider = provider,
                Model = model,
                Attempt = attempt,
                TotalAttempts = totalAttempts,
            });

            using var sessionCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            var sendTask = Task.Run(async () =>
            {
                try
                {
                    LiveAsrAudioFrame? pending = null;
                    await foreach (var frame in frames.ReadAllAsync(sessionCts.Token))
                    {
                        if (frame.IsFinal)
                        {
                            protocolSequence++;
                            var finalAudio = pending?.Pcm ?? Array.Empty<byte>();
                            if (pending is not null)
                                Interlocked.Exchange(ref latestAudioSequence, pending.Sequence);
                            var finalRequest = BuildAudioOnlyRequest(protocolSequence, finalAudio, isLast: true);
                            await ws.SendAsync(finalRequest, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);
                            return;
                        }

                        Interlocked.Increment(ref consumedAudioFrames);

                        if (pending is not null)
                        {
                            protocolSequence++;
                            Interlocked.Exchange(ref latestAudioSequence, pending.Sequence);
                            var audioRequest = BuildAudioOnlyRequest(protocolSequence, pending.Pcm, isLast: false);
                            await ws.SendAsync(audioRequest, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);
                        }
                        pending = frame;
                    }

                    protocolSequence++;
                    if (pending is not null)
                        Interlocked.Exchange(ref latestAudioSequence, pending.Sequence);
                    var lastRequest = BuildAudioOnlyRequest(
                        protocolSequence,
                        pending?.Pcm ?? Array.Empty<byte>(),
                        isLast: true);
                    await ws.SendAsync(lastRequest, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);
                }
                catch
                {
                    sessionCts.Cancel();
                    throw;
                }
            }, CancellationToken.None);

            var receiveTask = Task.Run(async () =>
            {
                try
                {
                    while (!sessionCts.IsCancellationRequested)
                    {
                        var response = await ReceiveOneAsync(ws, sessionCts.Token);
                        if (response.Code != 0)
                            throw new InvalidOperationException($"ASR 服务返回业务错误码 {response.Code}");

                        var text = ExtractTextFromPayload(response);
                        if (!string.IsNullOrWhiteSpace(text))
                        {
                            latestText = text.Trim();
                            await emit(new LiveAsrEvent
                            {
                                Type = response.IsLastPackage ? LiveAsrEventTypes.Final : LiveAsrEventTypes.Partial,
                                Sequence = Interlocked.Read(ref latestAudioSequence),
                                Text = latestText,
                                Stable = response.IsLastPackage,
                                Provider = provider,
                                Model = model,
                                Attempt = attempt,
                                TotalAttempts = totalAttempts,
                            });
                        }

                        if (response.IsLastPackage)
                            return;
                    }
                }
                catch
                {
                    sessionCts.Cancel();
                    throw;
                }
            }, CancellationToken.None);

            await sendTask;
            var finalTimeoutSeconds = Math.Clamp(
                int.TryParse(config?.GetValueOrDefault("finalTimeoutSeconds")?.ToString(), out var configuredTimeout)
                    ? configuredTimeout
                    : 8,
                3,
                20);
            var finished = await Task.WhenAny(
                receiveTask,
                Task.Delay(TimeSpan.FromSeconds(finalTimeoutSeconds), CancellationToken.None));
            if (finished != receiveTask)
            {
                sessionCts.Cancel();
                throw new TimeoutException($"实时 ASR 在 {finalTimeoutSeconds} 秒内未返回最终结果");
            }
            await receiveTask;
            return BuildLiveResult(latestText, provider, Interlocked.Read(ref consumedAudioFrames) > 0);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(
                ex,
                "[DoubaoStreamAsr.Live] 实时会话失败 provider={Provider} model={Model} attempt={Attempt}/{Total}",
                provider,
                model,
                attempt,
                totalAttempts);
            return new LiveAsrSessionResult
            {
                Completed = false,
                Degraded = true,
                ConsumedAudio = Interlocked.Read(ref consumedAudioFrames) > 0,
                Transcript = latestText,
                Provider = provider,
                Model = model,
                Error = ex.Message,
            };
        }
        finally
        {
            if (ws.State == WebSocketState.Open)
            {
                try
                {
                    await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
                }
                catch
                {
                    // 实时连接已经完成或异常断开，无需用关闭异常覆盖业务结果。
                }
            }
            safeTransport?.Dispose();
        }
    }

    // 仅在发出识别请求并结束收包后调用。空转写不改变已经发给厂商的型号。
    internal static LiveAsrSessionResult BuildLiveResult(string text, string? provider, bool consumedAudio)
    {
        var completed = !string.IsNullOrWhiteSpace(text);
        return new LiveAsrSessionResult
        {
            Completed = completed,
            Degraded = !completed,
            ConsumedAudio = consumedAudio,
            Transcript = text,
            Provider = provider,
            Model = DoubaoAsrTransformer.ModelName,
            Error = completed ? null : "实时 ASR 未返回可用文字",
        };
    }

    // 文件与实时转写共用连接出口；实时目标仍做既有安全校验，仅内部组织可用私网代理。
    private async Task<IDisposable?> ConnectUpstreamAsync(ClientWebSocket ws, string wsUrl,
        bool requirePublicPinnedWebSocket, ResolvedUpstreamProxy? upstreamProxy, CancellationToken ct,
        bool allowPrivateProxy = false)
    {
        if (upstreamProxy is not null)
        {
            if (requirePublicPinnedWebSocket)
            {
                if (_safeWebSocketConnector is null) throw new InvalidOperationException("外部 WebSocket 安全连接器不可用");
                if (upstreamProxy.Mode == "custom")
                    _safeWebSocketConnector.ValidateProxyTarget(wsUrl);
                else
                    await _safeWebSocketConnector.PrepareAsync(wsUrl, ct);
            }
            var publicOnly = requirePublicPinnedWebSocket && !(upstreamProxy.Mode == "custom" && allowPrivateProxy);
            var invoker = new HttpMessageInvoker(UpstreamProxy.CreateHandler(upstreamProxy, publicOnly), disposeHandler: true);
            try
            {
                await ws.ConnectAsync(new Uri(wsUrl), invoker, ct);
                return invoker;
            }
            catch { invoker.Dispose(); throw; }
        }
        if (requirePublicPinnedWebSocket)
        {
            if (_safeWebSocketConnector is null) throw new InvalidOperationException("外部 WebSocket 安全连接器不可用");
            return await _safeWebSocketConnector.ConnectAsync(ws, wsUrl, ct);
        }
        await ws.ConnectAsync(new Uri(wsUrl), ct);
        return null;
    }

    // ═══════════════════════════════════════════════════════════
    // 诊断辅助
    // ═══════════════════════════════════════════════════════════

    /// <summary>
    /// 初始化诊断包，让失败日志也能定位 URL、鉴权模式和请求 ID。
    /// </summary>
    private static AsrDiagnostic InitializeDiagnostic(
        StreamAsrResult result,
        string wsUrl,
        string appKey,
        string accessKey,
        Dictionary<string, object>? config)
    {
        var diag = result.Diagnostic;
        diag.WsUrl = wsUrl;
        diag.ResourceId = (config?.GetValueOrDefault("resourceId")?.ToString()) ?? "volc.bigasr.sauc.duration";
        diag.RequestId = Guid.NewGuid().ToString();
        diag.AppKeyPreview = MaskSecret(appKey);
        diag.AccessKeyPreview = MaskSecret(accessKey);
        diag.AuthMode = !string.IsNullOrEmpty(appKey) ? "双Key (X-Api-App-Key + X-Api-Access-Key)"
                       : !string.IsNullOrEmpty(accessKey) ? "单Key (x-api-key)"
                       : "无密钥（必然 401）";
        diag.WscatCommand = BuildWscatCommand(wsUrl, appKey, accessKey, diag.ResourceId, diag.RequestId);
        return diag;
    }

    /// <summary>
    /// 脱敏密钥：前 4 + *** + 后 2。少于 6 位时整体打码。
    /// </summary>
    private static string MaskSecret(string? secret)
    {
        if (string.IsNullOrEmpty(secret)) return "(空)";
        if (secret.Length < 6) return new string('*', secret.Length);
        return $"{secret[..4]}***{secret[^2..]} (len={secret.Length})";
    }

    /// <summary>
    /// 把 HTTP 状态码 / inner exception 翻译成人话 + 检查项。
    /// </summary>
    private static void FillHandshakeDiagnostic(AsrDiagnostic diag, System.Net.WebSockets.WebSocketException wsEx)
    {
        diag.RawErrorChain = BuildExceptionChain(wsEx);

        // 解析 message 里的 HTTP 状态码（"status code '401' when status code '101'"）
        var msg = wsEx.Message ?? "";
        var statusCode = ExtractStatusCode(msg);
        diag.HandshakeStatusCode = statusCode;

        diag.FriendlyError = statusCode switch
        {
            401 => $"WebSocket 握手 401（鉴权拒绝）。{diag.AuthMode}\n" +
                   $"用了 appKey={diag.AppKeyPreview}, accessKey={diag.AccessKeyPreview}, resourceId={diag.ResourceId}\n" +
                   "排查 checklist:\n" +
                   "  □ Exchange 配置中的 apiKey 顺序是否为 'appKey|accessKey'（管道前是 appKey）\n" +
                   "  □ accessKey 是否过期（火山控制台→访问控制→生成的 AT 默认 30 天）\n" +
                   "  □ accessKey 对应的子账号是否被授权 ServiceASR/SaucBigModel 资源\n" +
                   "  □ resourceId 与申请到的资源是否匹配（默认 volc.bigasr.sauc.duration）\n" +
                   "  □ 复制粘贴时是否带入了换行/空格（用 wscat 命令在本地复现可立即看出）",

            403 => $"WebSocket 握手 403（无权访问）。\n" +
                   $"用了 appKey={diag.AppKeyPreview}, resourceId={diag.ResourceId}\n" +
                   "排查 checklist:\n" +
                   "  □ appKey 与 accessKey 是否归属同一个火山账号\n" +
                   "  □ 资源 quota 是否耗尽（控制台→用量）\n" +
                   "  □ 当前 IP 是否被该 accessKey 的 IP 白名单拒绝",

            >= 500 and < 600 => $"WebSocket 握手 {statusCode}（豆包服务端故障）。\n" +
                                "排查 checklist:\n" +
                                "  □ 火山引擎 status 页是否报告故障\n" +
                                "  □ 等几分钟重试，多发生在版本切换/重启窗口\n" +
                                $"  □ requestId={diag.RequestId} 提供给火山客服可加速定位",

            >= 400 and < 500 => $"WebSocket 握手 {statusCode}（客户端请求被拒绝）。" +
                                $"raw: {msg}",

            _ => $"WebSocket 通信失败: {msg}\n可能是网络/DNS/TLS 问题。inner: {wsEx.InnerException?.Message ?? "(无)"}",
        };
    }

    private static int? ExtractStatusCode(string message)
    {
        // 形如 "The server returned status code '401' when status code '101' was expected."
        var m = System.Text.RegularExpressions.Regex.Match(message, @"status code '(\d{3})'");
        return m.Success && int.TryParse(m.Groups[1].Value, out var code) ? code : null;
    }

    private static string BuildExceptionChain(Exception ex)
    {
        var chain = new List<string>();
        var current = (Exception?)ex;
        var depth = 0;
        while (current != null && depth < 5)
        {
            chain.Add($"[{current.GetType().Name}] {current.Message}");
            current = current.InnerException;
            depth++;
        }
        return string.Join(" → ", chain);
    }

    /// <summary>
    /// 生成 wscat 等价命令（脱敏后），方便用户在本地复现握手定位密钥问题。
    /// </summary>
    private static string BuildWscatCommand(string wsUrl, string appKey, string accessKey, string resourceId, string requestId)
    {
        var sb = new StringBuilder();
        sb.Append("wscat -c ").Append(wsUrl);
        sb.Append(" \\\n  -H \"X-Api-Resource-Id: ").Append(resourceId).Append('"');
        sb.Append(" \\\n  -H \"X-Api-Request-Id: ").Append(requestId).Append('"');
        if (!string.IsNullOrEmpty(appKey))
        {
            sb.Append(" \\\n  -H \"X-Api-App-Key: ").Append(MaskSecret(appKey)).Append('"');
            sb.Append(" \\\n  -H \"X-Api-Access-Key: ").Append(MaskSecret(accessKey)).Append('"');
        }
        else
        {
            sb.Append(" \\\n  -H \"x-api-key: ").Append(MaskSecret(accessKey)).Append('"');
        }
        sb.Append("\n# 注意：上面的 key 已脱敏，本地复现请填回完整值。");
        return sb.ToString();
    }

    // ═══════════════════════════════════════════════════════════
    // 帧构建
    // ═══════════════════════════════════════════════════════════

    private byte[] BuildFullClientRequest(int seq, int channels, int bits, int rate, Dictionary<string, object>? config)
    {
        var header = new byte[]
        {
            (byte)((ProtocolVersion.V1 << 4) | 1),
            (byte)((MessageType.ClientFullRequest << 4) | MsgFlags.PosSequence),
            (byte)((Serialization.Json << 4) | Compression.Gzip),
            0x00
        };

        var payload = BuildRecognitionRequest(channels, bits, rate, config);

        var payloadBytes = GzipCompress(Encoding.UTF8.GetBytes(payload.ToJsonString()));

        using var ms = new MemoryStream();
        ms.Write(header, 0, header.Length);
        WriteInt32BigEndian(ms, seq);
        WriteUInt32BigEndian(ms, (uint)payloadBytes.Length);
        ms.Write(payloadBytes, 0, payloadBytes.Length);
        return ms.ToArray();
    }

    internal static JsonObject BuildRecognitionRequest(
        int channels,
        int bits,
        int rate,
        Dictionary<string, object>? config)
        => new()
        {
            ["user"] = new JsonObject { ["uid"] = "prd-agent" },
            ["audio"] = new JsonObject
            {
                ["format"] = "pcm",
                ["codec"] = "pcm",
                ["rate"] = rate,
                ["bits"] = bits,
                ["channel"] = channels
            },
            ["request"] = new JsonObject
            {
                ["model_name"] = DoubaoAsrTransformer.ModelName,
                ["enable_itn"] = GetBool(config, "enableItn", true),
                ["enable_punc"] = GetBool(config, "enablePunc", true),
                ["enable_ddc"] = GetBool(config, "enableDdc", true),
                // 实时预览和整段补转写都使用累计结果，后一帧可以修正前一帧。
                ["result_type"] = "full",
                ["show_utterances"] = true,
                ["enable_speaker_info"] = GetBool(config, "enableSpeakerInfo", true),
                ["enable_nonstream"] = false
            }
        };

    private static byte[] BuildAudioOnlyRequest(int seq, byte[] segment, bool isLast)
    {
        var flags = isLast ? MsgFlags.NegWithSequence : MsgFlags.PosSequence;
        var actualSeq = isLast ? -seq : seq;

        var header = new byte[]
        {
            (byte)((ProtocolVersion.V1 << 4) | 1),
            (byte)((MessageType.ClientAudioOnlyRequest << 4) | flags),
            (byte)((0 << 4) | Compression.Gzip), // 无序列化，有压缩
            0x00
        };

        var compressed = GzipCompress(segment);

        using var ms = new MemoryStream();
        ms.Write(header, 0, header.Length);
        WriteInt32BigEndian(ms, actualSeq);
        WriteUInt32BigEndian(ms, (uint)compressed.Length);
        ms.Write(compressed, 0, compressed.Length);
        return ms.ToArray();
    }

    // ═══════════════════════════════════════════════════════════
    // 帧解析
    // ═══════════════════════════════════════════════════════════

    private async Task<AsrResponseFrame> ReceiveOneAsync(ClientWebSocket ws, CancellationToken ct)
    {
        var buffer = new byte[1024 * 1024]; // 1MB buffer
        using var ms = new MemoryStream();
        WebSocketReceiveResult wsResult;

        do
        {
            wsResult = await ws.ReceiveAsync(new ArraySegment<byte>(buffer), ct);
            ms.Write(buffer, 0, wsResult.Count);
        } while (!wsResult.EndOfMessage);

        if (wsResult.MessageType == WebSocketMessageType.Close)
        {
            _logger.LogWarning("[DoubaoStreamAsr] 收到 WebSocket Close 帧, closeStatus={Status}, desc={Desc}",
                ws.CloseStatus, ws.CloseStatusDescription);
            return new AsrResponseFrame { IsLastPackage = true };
        }

        return ParseResponse(ms.ToArray());
    }

    private AsrResponseFrame ParseResponse(byte[] msg)
    {
        var response = new AsrResponseFrame();

        if (msg.Length < 4) return response;

        var headerSize = msg[0] & 0x0f;
        var messageType = (byte)(msg[1] >> 4);
        var flags = (byte)(msg[1] & 0x0f);
        var serializationMethod = (byte)(msg[2] >> 4);
        var compression = (byte)(msg[2] & 0x0f);

        var payload = msg.AsSpan(headerSize * 4);

        // 解析 flags
        if ((flags & 0x01) != 0 && payload.Length >= 4)
        {
            response.PayloadSequence = ReadInt32BigEndian(payload);
            payload = payload[4..];
        }
        if ((flags & 0x02) != 0)
        {
            response.IsLastPackage = true;
        }
        if ((flags & 0x04) != 0 && payload.Length >= 4)
        {
            response.Event = ReadInt32BigEndian(payload);
            payload = payload[4..];
        }

        // 解析 message type
        if (messageType == MessageType.ServerFullResponse && payload.Length >= 4)
        {
            response.PayloadSize = ReadUInt32BigEndian(payload);
            payload = payload[4..];
        }
        else if (messageType == MessageType.ServerErrorResponse && payload.Length >= 8)
        {
            response.Code = ReadInt32BigEndian(payload);
            response.PayloadSize = ReadUInt32BigEndian(payload[4..]);
            payload = payload[8..];
        }

        if (payload.IsEmpty) return response;

        // 解压缩
        byte[] decompressed;
        if (compression == Compression.Gzip)
        {
            try
            {
                decompressed = GzipDecompress(payload.ToArray());
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[DoubaoStreamAsr] Gzip 解压失败");
                return response;
            }
        }
        else
        {
            decompressed = payload.ToArray();
        }

        // 解析 JSON payload
        if (serializationMethod == Serialization.Json && decompressed.Length > 0)
        {
            try
            {
                response.PayloadMsg = JsonSerializer.Deserialize<JsonElement>(decompressed);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[DoubaoStreamAsr] JSON 解析失败");
            }
        }

        return response;
    }

    // ═══════════════════════════════════════════════════════════
    // 结果提取
    // ═══════════════════════════════════════════════════════════

    private static string ExtractTextFromPayload(AsrResponseFrame resp)
    {
        if (resp.PayloadMsg == null) return "";
        try
        {
            var payload = resp.PayloadMsg.Value;
            if (!payload.TryGetProperty("result", out var result)) return "";

            // result 可能是对象（WebSocket 模式）或数组（HTTP 模式）
            if (result.ValueKind == JsonValueKind.Object)
            {
                if (result.TryGetProperty("text", out var text))
                    return text.GetString() ?? "";
            }
            else if (result.ValueKind == JsonValueKind.Array)
            {
                var sb = new StringBuilder();
                foreach (var item in result.EnumerateArray())
                {
                    if (item.TryGetProperty("text", out var text))
                        sb.Append(text.GetString());
                }
                return sb.ToString();
            }
        }
        catch { /* skip */ }
        return "";
    }

    // full 模式中每帧都是截至当前的全文快照。收尾空包不覆盖有效结果，
    // 同一快照中的相同句子可能确实说了两次，不能按文本去重。
    internal static (string Text, List<StreamAsrSegment> Segments) ExtractFinalSnapshot(
        IReadOnlyList<AsrResponseFrame> responses)
    {
        for (var i = responses.Count - 1; i >= 0; i--)
        {
            if (responses[i].PayloadMsg is not { ValueKind: JsonValueKind.Object } payload
                || !payload.TryGetProperty("result", out var result)) continue;

            var segments = new List<StreamAsrSegment>();
            if (result.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in result.EnumerateArray())
                {
                    if (ReadText(item) is { Length: > 0 } part)
                        segments.Add(new StreamAsrSegment { Text = part });
                }
                if (segments.Count == 0) continue;
                return (string.Concat(segments.Select(s => s.Text)), segments);
            }
            if (result.ValueKind != JsonValueKind.Object) continue;

            var text = ReadText(result);
            if (result.TryGetProperty("utterances", out var utterances)
                && utterances.ValueKind == JsonValueKind.Array)
            {
                foreach (var utterance in utterances.EnumerateArray())
                {
                    var sentence = ReadText(utterance);
                    if (sentence.Length == 0) continue;
                    var start = ReadTime(utterance, "start_time");
                    var end = ReadTime(utterance, "end_time");
                    segments.Add(new StreamAsrSegment
                    {
                        Text = sentence,
                        StartSec = start,
                        DurationSec = Math.Max(0, (end ?? 0) - (start ?? 0)),
                        SpeakerId = ResolveSpeakerId(utterance),
                    });
                }
            }

            if (segments.Count > 0)
            {
                var joined = string.Concat(segments.Select(s => s.Text));
                if (text.Length == 0) return (joined, segments);
                // 部分响应只给出已定稿句的时间轴。若全文另有内容，不能让
                // 下游优先读取不完整的分段而丢掉尾句。
                if (Content(joined).SequenceEqual(Content(text))) return (text, segments);
            }

            if (text.Length == 0) continue;
            var duration = result.TryGetProperty("additions", out var additions)
                ? ReadTime(additions, "duration") : null;
            return (text, [new StreamAsrSegment { Text = text, DurationSec = duration ?? 0 }]);
        }
        return ("", []);

        static string ReadText(JsonElement node) =>
            node.ValueKind == JsonValueKind.Object && node.TryGetProperty("text", out var text)
                && text.ValueKind == JsonValueKind.String ? text.GetString()!.Trim() : "";

        static IEnumerable<char> Content(string value) =>
            value.Where(c => !char.IsWhiteSpace(c) && !char.IsPunctuation(c));

        static double? ReadTime(JsonElement node, string name)
        {
            if (node.ValueKind != JsonValueKind.Object || !node.TryGetProperty(name, out var value))
                return null;
            return double.TryParse(value.ToString(), System.Globalization.CultureInfo.InvariantCulture, out var ms)
                && double.IsFinite(ms) && ms >= 0 ? ms / 1000.0 : null;
        }
    }

    internal static string? ResolveSpeakerId(JsonElement utterance)
    {
        foreach (var key in new[] { "speaker_id", "speaker", "speakerId" })
        {
            if (!utterance.TryGetProperty(key, out var value)) continue;
            if (value.ValueKind == JsonValueKind.String)
                return string.IsNullOrWhiteSpace(value.GetString()) ? null : value.GetString();
            if (value.ValueKind == JsonValueKind.Number)
                return value.GetRawText();
        }

        if (utterance.TryGetProperty("speaker_info", out var info)
            && info.ValueKind == JsonValueKind.Object)
            return ResolveSpeakerId(info);

        return null;
    }

    // ═══════════════════════════════════════════════════════════
    // WAV 解析
    // ═══════════════════════════════════════════════════════════

    /// <summary>
    /// 使用 ffmpeg 将任意音频格式转换为 16kHz 单声道 16bit WAV
    /// </summary>
    private async Task<byte[]?> ConvertToWavWithFfmpeg(byte[] inputData)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"asr_{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        var inputPath = Path.Combine(tempDir, "input");
        var outputPath = Path.Combine(tempDir, "output.wav");

        try
        {
            await File.WriteAllBytesAsync(inputPath, inputData);

            var psi = new System.Diagnostics.ProcessStartInfo
            {
                FileName = "ffmpeg",
                Arguments = $"-i \"{inputPath}\" -acodec pcm_s16le -ac 1 -ar 16000 -f wav -y \"{outputPath}\"",
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true
            };

            using var process = System.Diagnostics.Process.Start(psi);
            if (process == null)
            {
                _logger.LogError("[DoubaoStreamAsr] ffmpeg 进程启动失败");
                return null;
            }

            var stderr = await process.StandardError.ReadToEndAsync();
            await process.WaitForExitAsync();

            if (process.ExitCode != 0)
            {
                _logger.LogWarning("[DoubaoStreamAsr] ffmpeg 退出码={ExitCode}, stderr={Stderr}",
                    process.ExitCode, stderr.Length > 500 ? stderr[^500..] : stderr);
                return null;
            }

            if (!File.Exists(outputPath))
            {
                _logger.LogWarning("[DoubaoStreamAsr] ffmpeg 输出文件不存在");
                return null;
            }

            return await File.ReadAllBytesAsync(outputPath);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[DoubaoStreamAsr] ffmpeg 转换异常");
            return null;
        }
        finally
        {
            try { Directory.Delete(tempDir, true); } catch { /* ignore */ }
        }
    }

    private static bool IsWavFile(byte[] data)
    {
        return data.Length >= 44 &&
               data[0] == 'R' && data[1] == 'I' && data[2] == 'F' && data[3] == 'F' &&
               data[8] == 'W' && data[9] == 'A' && data[10] == 'V' && data[11] == 'E';
    }

    private static WavInfo ReadWavInfo(byte[] data)
    {
        var channels = BitConverter.ToInt16(data, 22);
        var sampleRate = BitConverter.ToInt32(data, 24);
        var bitsPerSample = BitConverter.ToInt16(data, 34);

        // 查找 data 子块
        var pos = 36;
        while (pos < data.Length - 8)
        {
            var subId = Encoding.ASCII.GetString(data, pos, 4);
            var subSize = BitConverter.ToInt32(data, pos + 4);
            if (subId == "data")
            {
                var pcm = new byte[subSize];
                Array.Copy(data, pos + 8, pcm, 0, Math.Min(subSize, data.Length - pos - 8));
                return new WavInfo(channels, bitsPerSample, sampleRate, pcm);
            }
            pos += 8 + subSize;
        }

        // fallback: 跳过 44 字节 header
        var fallbackPcm = new byte[data.Length - 44];
        Array.Copy(data, 44, fallbackPcm, 0, fallbackPcm.Length);
        return new WavInfo(channels, bitsPerSample, sampleRate, fallbackPcm);
    }

    // ═══════════════════════════════════════════════════════════
    // 工具方法
    // ═══════════════════════════════════════════════════════════

    private static byte[] GzipCompress(byte[] data)
    {
        using var output = new MemoryStream();
        using (var gzip = new GZipStream(output, CompressionLevel.Fastest))
        {
            gzip.Write(data, 0, data.Length);
        }
        return output.ToArray();
    }

    private static byte[] GzipDecompress(byte[] data)
    {
        using var input = new MemoryStream(data);
        using var gzip = new GZipStream(input, CompressionMode.Decompress);
        using var output = new MemoryStream();
        gzip.CopyTo(output);
        return output.ToArray();
    }

    private static void WriteInt32BigEndian(Stream s, int value)
    {
        var bytes = BitConverter.GetBytes(value);
        if (BitConverter.IsLittleEndian) Array.Reverse(bytes);
        s.Write(bytes, 0, 4);
    }

    private static void WriteUInt32BigEndian(Stream s, uint value)
    {
        var bytes = BitConverter.GetBytes(value);
        if (BitConverter.IsLittleEndian) Array.Reverse(bytes);
        s.Write(bytes, 0, 4);
    }

    private static int ReadInt32BigEndian(ReadOnlySpan<byte> data)
    {
        var bytes = data[..4].ToArray();
        if (BitConverter.IsLittleEndian) Array.Reverse(bytes);
        return BitConverter.ToInt32(bytes, 0);
    }

    private static uint ReadUInt32BigEndian(ReadOnlySpan<byte> data)
    {
        var bytes = data[..4].ToArray();
        if (BitConverter.IsLittleEndian) Array.Reverse(bytes);
        return BitConverter.ToUInt32(bytes, 0);
    }

    /// <summary>
    /// PCM 重采样：多声道→单声道（取左声道）+ 采样率转换（线性插值）
    /// 仅支持 16bit PCM
    /// </summary>
    private static byte[] ResamplePcm(byte[] pcm, int srcChannels, int srcBits, int srcRate, int dstChannels, int dstRate)
    {
        var bytesPerSample = srcBits / 8; // 2 for 16bit
        var srcFrameSize = srcChannels * bytesPerSample;
        var srcFrameCount = pcm.Length / srcFrameSize;

        // 1. 提取左声道（或单声道直接用）为 short[]
        var srcSamples = new short[srcFrameCount];
        for (var i = 0; i < srcFrameCount; i++)
        {
            srcSamples[i] = BitConverter.ToInt16(pcm, i * srcFrameSize);
        }

        // 2. 采样率转换（线性插值）
        var ratio = (double)srcRate / dstRate;
        var dstFrameCount = (int)(srcFrameCount / ratio);
        var dstSamples = new short[dstFrameCount];

        for (var i = 0; i < dstFrameCount; i++)
        {
            var srcPos = i * ratio;
            var idx = (int)srcPos;
            var frac = srcPos - idx;

            if (idx + 1 < srcFrameCount)
                dstSamples[i] = (short)(srcSamples[idx] * (1 - frac) + srcSamples[idx + 1] * frac);
            else if (idx < srcFrameCount)
                dstSamples[i] = srcSamples[idx];
        }

        // 3. 转回 byte[]
        var result = new byte[dstFrameCount * dstChannels * bytesPerSample];
        for (var i = 0; i < dstFrameCount; i++)
        {
            var bytes = BitConverter.GetBytes(dstSamples[i]);
            result[i * 2] = bytes[0];
            result[i * 2 + 1] = bytes[1];
        }

        return result;
    }

    private static List<byte[]> SplitAudio(byte[] data, int segmentSize)
    {
        var segments = new List<byte[]>();
        for (var i = 0; i < data.Length; i += segmentSize)
        {
            var end = Math.Min(i + segmentSize, data.Length);
            var segment = new byte[end - i];
            Array.Copy(data, i, segment, 0, segment.Length);
            segments.Add(segment);
        }
        return segments;
    }

    private static bool GetBool(Dictionary<string, object>? config, string key, bool defaultValue)
    {
        if (config == null) return defaultValue;
        if (!config.TryGetValue(key, out var val)) return defaultValue;
        if (val is bool b) return b;
        if (val is string s && bool.TryParse(s, out var parsed)) return parsed;
        return defaultValue;
    }

    // ═══════════════════════════════════════════════════════════
    // 内部类型
    // ═══════════════════════════════════════════════════════════

    private record WavInfo(int Channels, int BitsPerSample, int SampleRate, byte[] PcmData);
}

/// <summary>流式 ASR 响应帧</summary>
public class AsrResponseFrame
{
    public int Code { get; set; }
    public int Event { get; set; }
    public bool IsLastPackage { get; set; }
    public int PayloadSequence { get; set; }
    public uint PayloadSize { get; set; }
    public JsonElement? PayloadMsg { get; set; }
}

/// <summary>流式 ASR 转录结果</summary>
public class StreamAsrResult
{
    // 握手和本地音频转换都可能失败，进入执行器不能证明识别首帧已经发出。
    internal bool RecognitionRequestSent { get; set; }
    public bool Success { get; set; }
    public string FullText { get; set; } = "";
    public List<StreamAsrSegment> Segments { get; set; } = new();
    public List<AsrResponseFrame> Responses { get; set; } = new();
    public string? Error { get; set; }
    /// <summary>调试用诊断信息 — 永远填充，便于排查黑盒错误</summary>
    public AsrDiagnostic Diagnostic { get; set; } = new();
}

/// <summary>流式 ASR 分段</summary>
public class StreamAsrSegment
{
    /// <summary>上游提供的绝对起点。只有时长的旧结果按前一段终点顺推。</summary>
    public double? StartSec { get; set; }
    public string Text { get; set; } = "";
    public double DurationSec { get; set; }
    public string? SpeakerId { get; set; }
}

/// <summary>
/// ASR 调用诊断包，所有字段都设计为前端可直接展示。
/// 密钥字段经过脱敏 (前4 + *** + 后2)，避免泄露。
/// </summary>
public class AsrDiagnostic
{
    public string? WsUrl { get; set; }
    public string? ResourceId { get; set; }
    public string? RequestId { get; set; }
    public string? AppKeyPreview { get; set; }
    public string? AccessKeyPreview { get; set; }
    /// <summary>"双Key" / "单Key" / "无密钥"</summary>
    public string AuthMode { get; set; } = "未初始化";
    public AsrAudioInfo? Audio { get; set; }
    /// <summary>握手时收到的非 101 状态码（如 401 / 403）</summary>
    public int? HandshakeStatusCode { get; set; }
    /// <summary>异常的完整 message + InnerException 链</summary>
    public string? RawErrorChain { get; set; }
    /// <summary>面向用户的人话翻译（含可能原因 checklist）</summary>
    public string? FriendlyError { get; set; }
    /// <summary>等价的 wscat 命令，方便复制到本地复现握手</summary>
    public string? WscatCommand { get; set; }
}

public class AsrAudioInfo
{
    public int Channels { get; set; }
    public int BitsPerSample { get; set; }
    public int SampleRate { get; set; }
    public int PcmBytes { get; set; }
    public int SegmentCount { get; set; }
}
