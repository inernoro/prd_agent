using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

/// <summary>
/// OpenDesign 的第二条传输面：MAP 按 map-design-executor-v1 直接调用独立部署的设计执行服务
///（compose 服务 design-opendesign），不再经过 CDS Remote Agent 会话。
///
/// 协议见 doc/spec.platform.design-runtime.protocol.md；服务端契约的唯一判据是
/// design-runtime/opendesign/src/protocol.ts 与 http/server.ts。
///
/// 工作区下载、预览与结果提交仍回到 MAP；模型出口则使用按任务签发的短期凭据直接进入 LLMGW，
/// MAP 不再代理模型请求正文。事件翻译与 CDS 路径共用 <see cref="OpenDesignEventTranslator"/>。
/// 任何失败都如实失败，绝不静默改走 CDS 会话（判据与接线纪律 形状 10）；回退只能由运维改开关。
/// </summary>
public sealed class OpenDesignServiceArtifactExecutor : IDesignArtifactExecutor, IDesignArtifactProviderProbe
{
    internal const string ExecutorProtocol = "map-design-executor-v1";
    internal const string TransportLogName = "service";

    /// <summary>交给服务的整任务上限，与经 CDS 时的 15 分钟一致。</summary>
    internal const int TaskTimeoutSeconds = 900;

    private static readonly TimeSpan ProbeTimeout = TimeSpan.FromSeconds(8);
    private static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan CancelTimeout = TimeSpan.FromSeconds(5);

    /// <summary>票据到期前至少留出的余量：别让任务在最后一分钟因票据过期而白跑。</summary>
    private static readonly TimeSpan TicketSafetyMargin = TimeSpan.FromSeconds(60);

    /// <summary>服务自己在 timeoutSeconds 到点后会发 error 事件；MAP 多等这么久再判它失联。</summary>
    private static readonly TimeSpan EventGrace = TimeSpan.FromSeconds(120);

    /// <summary>服务空闲时每 15 秒发一次 keepalive，一分钟一个字节都没有就当连接已断，续读。</summary>
    internal static readonly TimeSpan StreamIdleTimeout = TimeSpan.FromSeconds(60);

    /// <summary>服务自报「引擎启动中 / 重拉中」时最多等多久；再久就不是「等一下」能解决的了。</summary>
    private static readonly TimeSpan MaxUnavailableWait = TimeSpan.FromMinutes(2);

    private static readonly TimeSpan FallbackTicketTtl = TimeSpan.FromMinutes(25);
    private const int MaxConsecutiveStreamFailures = 5;
    private const int DefaultBusyRetrySeconds = 15;
    private const int DefaultUnavailableRetrySeconds = 10;
    private const string SubmitTimeoutCode = "submit_timeout";
    private const string SubmitConnectionLostCode = "submit_connection_lost";

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    private readonly IHttpClientFactory _httpClientFactory;
    private readonly IDesignArtifactWorkspaceBroker _workspaceBroker;
    private readonly IDesignArtifactGatewayGrantService _gatewayGrants;
    private readonly IConfiguration _configuration;
    private readonly ILogger<OpenDesignServiceArtifactExecutor> _logger;
    private readonly QuickCreationFilmCheckpointStorage? _filmCheckpoints;

    public OpenDesignServiceArtifactExecutor(
        IHttpClientFactory httpClientFactory,
        IDesignArtifactWorkspaceBroker workspaceBroker,
        IDesignArtifactGatewayGrantService gatewayGrants,
        IConfiguration configuration,
        ILogger<OpenDesignServiceArtifactExecutor> logger,
        QuickCreationFilmCheckpointStorage? filmCheckpoints = null,
        CdsFilmRenderer? filmRenderer = null)
    {
        _httpClientFactory = httpClientFactory;
        _workspaceBroker = workspaceBroker;
        _gatewayGrants = gatewayGrants;
        _configuration = configuration;
        _logger = logger;
        _filmCheckpoints = filmCheckpoints;
        _filmRenderer = filmRenderer;
    }

    /// <summary>排队与重连之间的等待。测试替换它，免得真等 15 秒。</summary>
    internal Func<TimeSpan, CancellationToken, Task> Delay { get; init; } = Task.Delay;

    /// <summary>排队、不可用与读事件的截止时间都按它算。测试换成随 <see cref="Delay"/> 推进的假时钟。</summary>
    internal Func<DateTime> UtcNow { get; init; } = () => DateTime.UtcNow;

    public string Runtime => DesignArtifactRuntimes.OpenDesign;

    public bool Supports(string artifactType, string operation) =>
        artifactType == DesignArtifactTypes.CodeFilm
            ? operation == DesignArtifactOperations.Generate
            : artifactType == DesignArtifactTypes.WebPage
              && operation is DesignArtifactOperations.Generate or DesignArtifactOperations.Edit;

    private readonly CdsFilmRenderer? _filmRenderer;
    internal bool CoverAvailable => _filmRenderer is not { Enabled: true } || _filmRenderer.Ready;

    private async Task<HttpResponseMessage> RequestCoverAsync(string? codeFilmSlot, byte[] bundle, double[] coverTimes, CancellationToken ct)
    {
        var transport = OpenDesignTransportResolver.ResolveForCodeFilmSlot(_configuration, codeFilmSlot);
        if (transport.Transport != OpenDesignTransport.Service || transport.BaseUrl == null || transport.ApiKey == null || transport.Problem != null)
            throw new InvalidOperationException("Cloud cover service is unavailable");
        using var request = new HttpRequestMessage(HttpMethod.Post, Endpoint(transport, "v1/film-covers"))
        {
            Content = JsonContent.Create(new { html = QuickCreationBrowserPlayback.RenderSandbox(bundle, captureOnly: true), coverTimes },
                options: QuickCreationBrowserPlayback.CompactJsonOptions),
        };
        Authorize(request, transport);
        return await CreateClient().SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
    }

    internal async Task<string?> CreateFilmCoverAsync(DesignArtifactRun run, IDesignArtifactWorkspaceBroker broker,
        QuickCreationNarrationService narration, QuickCreationCoverAttempt attempt, CancellationToken ct)
    {
        if (_filmRenderer is { Enabled: true })
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(45));
            var result = await _filmRenderer.RenderAsync(run, null, attempt.Scene ?? 0, timeout.Token);
            attempt.HttpStatus = result.Status;
            attempt.ContentSha256 = result.Sha256;
            attempt.Result = result.Stage ?? "rendered";
            return result.Reference;
        }

        var bytes = await narration.ReadPlaybackAsync(run, broker, ct);
        using var bundle = JsonDocument.Parse(bytes);
        var scenes = bundle.RootElement.GetProperty("scenes");
        var opening = bundle.RootElement.TryGetProperty("openingCover", out var cover) && cover.ValueKind == JsonValueKind.True;
        var times = attempt.Scene is { } scene
            ? scene == 1 && opening ? new[] { 0d } : QuickCreationHostingWorker.SelectCoverTimes(scenes, scene)
            : QuickCreationHostingWorker.SelectCoverTimes(scenes);
        if (times.Length == 0)
        {
            attempt.Result = "scene";
            return null;
        }
        var image = await RenderFilmCoverAsync(run.CodeFilmRuntimeSlot, bytes,
            opening && attempt.Scene == null ? [0, .. times] : times, attempt, ct);
        return image == null ? null : "data:image/webp;base64," + Convert.ToBase64String(image);
    }

    internal async Task<byte[]?> RenderFilmCoverAsync(string? codeFilmSlot, byte[] bundle, double[] coverTimes,
        QuickCreationCoverAttempt attempt, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(40));
        using var response = await RequestCoverAsync(codeFilmSlot, bundle, coverTimes, timeout.Token);
        attempt.HttpStatus = (int)response.StatusCode;
        attempt.Result = response.IsSuccessStatusCode ? "invalid_image" : $"http_{attempt.HttpStatus}";
        if (response.Content.Headers.ContentLength is > 96 * 1024) return null;
        await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
        var buffer = new byte[96 * 1024 + 1];
        var length = await stream.ReadAtLeastAsync(buffer, buffer.Length, throwOnEndOfStream: false, cancellationToken: timeout.Token);
        if (length == buffer.Length) return null;
        attempt.ContentSha256 = Convert.ToHexString(SHA256.HashData(buffer.AsSpan(0, length))).ToLowerInvariant();
        return response.IsSuccessStatusCode && response.Content.Headers.ContentType?.MediaType == "image/webp"
            && length >= 24 && buffer.AsSpan(0, 4).SequenceEqual("RIFF"u8) && buffer.AsSpan(8, 4).SequenceEqual("WEBP"u8)
            ? buffer[..length] : null;
    }

    internal async Task<byte[]?> ReadRetainedFilmAsync(string runId, CancellationToken ct, string? codeFilmSlot = null)
    {
        var transport = OpenDesignTransportResolver.ResolveForCodeFilmSlot(_configuration, codeFilmSlot);
        if (transport.Transport != OpenDesignTransport.Service || transport.Problem != null
            || transport.BaseUrl == null || transport.ApiKey == null)
            return null;

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RequestTimeout);
        using var request = new HttpRequestMessage(
            HttpMethod.Get, Endpoint(transport, $"v1/tasks/{Uri.EscapeDataString(runId)}/film-recovery"));
        Authorize(request, transport);
        using var response = await CreateClient().SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        if (response.StatusCode == HttpStatusCode.NotFound) return null;
        response.EnsureSuccessStatusCode();

        var length = response.Content.Headers.ContentLength;
        if (length == null || length < 32 || length > DesignArtifactWorkspaceBroker.MaxCodeFilmOutputBytes * 3 / 4
            || response.Content.Headers.ContentType?.MediaType != "video/mp4"
            || !response.Headers.TryGetValues("X-Content-Sha256", out var values))
            throw new InvalidDataException("设计服务返回的影片大小、类型或校验值不符合约定");
        var expected = values.FirstOrDefault();
        var bytes = await response.Content.ReadAsByteArrayAsync(timeout.Token);
        var actual = Convert.ToHexString(SHA256.HashData(bytes));
        if (bytes.LongLength != length || !string.Equals(actual, expected, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("设计服务返回的影片校验失败");
        _logger.LogInformation("已恢复 OpenDesign 影片 run={RunId} bytes={Length} sha256={Sha256}", runId, length, actual);
        return bytes;
    }

    internal async Task<(FilmProjectCheckpointSummary? Checkpoint, bool NotRetained)> ReadFilmProjectAsync(DesignArtifactRun run, CancellationToken ct)
    {
        if (QuickCreationFilmCheckpointStorage.Available(run) is { } retained)
            return (new FilmProjectCheckpointSummary(retained.CompletedScenes, retained.NarrationClips, retained.IncompleteScene), false);
        var transport = OpenDesignTransportResolver.ResolveForCodeFilmSlot(_configuration, run.CodeFilmRuntimeSlot);
        return await ReadNativeFilmProjectAsync(transport, run.Id, ct);
    }

    private async Task<(FilmProjectCheckpointSummary? Checkpoint, bool NotRetained)> ReadNativeFilmProjectAsync(
        OpenDesignTransportResolution transport, string runId, CancellationToken ct)
    {
        if (transport.Transport != OpenDesignTransport.Service || transport.Problem != null
            || transport.BaseUrl == null || transport.ApiKey == null) return default;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(ProbeTimeout);
        using var request = new HttpRequestMessage(HttpMethod.Get,
            Endpoint(transport, $"v1/tasks/{Uri.EscapeDataString(runId)}/film-project"));
        Authorize(request, transport);
        try
        {
            using var response = await CreateClient().SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if (response.StatusCode != HttpStatusCode.NotFound) response.EnsureSuccessStatusCode();
            await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
            var buffer = new byte[4096];
            var size = await stream.ReadAtLeastAsync(buffer, buffer.Length, false, timeout.Token);
            if (size == buffer.Length) return default;
            var document = JsonNode.Parse(buffer.AsSpan(0, size));
            if (response.StatusCode == HttpStatusCode.NotFound)
                return (null, document?["error"]?["code"]?.GetValue<string>() == "checkpoint_not_retained");
            var checkpoint = document?["checkpoint"];
            var scenes = checkpoint?["completedScenes"]?.GetValue<int>() ?? 0;
            var voice = checkpoint?["narrationClips"]?.GetValue<int>() ?? 0;
            if (scenes is < 0 or > 160 || voice is < 0 or > 160 || scenes + voice == 0) return default;
            var incompleteScene = checkpoint?["incompleteScene"]?.GetValue<int>();
            return (new FilmProjectCheckpointSummary(scenes, voice,
                incompleteScene >= 1 && incompleteScene <= scenes + 1 && scenes < 100 ? incompleteScene : null), false);
        }
        catch (Exception error) when (error is HttpRequestException or IOException or JsonException or FormatException or InvalidOperationException
            || (error is OperationCanceledException && !ct.IsCancellationRequested))
        {
            _logger.LogWarning(error, "暂时无法确认原视频项目的检查点 run={RunId}", runId);
            return default;
        }
    }

    internal async Task SaveStoppedFilmProjectAsync(DesignArtifactRun run)
    {
        var transport = OpenDesignTransportResolver.ResolveForCodeFilmSlot(_configuration, run.CodeFilmRuntimeSlot);
        if (transport.Transport != OpenDesignTransport.Service || transport.Problem != null
            || transport.BaseUrl == null || transport.ApiKey == null) return;
        using var save = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await PersistFilmProjectAsync(transport, run, save.Token);
    }

    private async Task PersistFilmProjectAsync(OpenDesignTransportResolution transport, DesignArtifactRun run, CancellationToken ct)
    {
        if (_filmCheckpoints is null || run.QuickCreation?.BrowserFilm != true) return;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromMinutes(2));
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get,
                Endpoint(transport, $"v1/tasks/{Uri.EscapeDataString(run.Id)}/film-project?snapshot=true"));
            Authorize(request, transport);
            if (run.BrowserFilmCheckpoint is { } previous)
                request.Headers.IfNoneMatch.Add(new EntityTagHeaderValue($"\"{previous.ContentSha256}\""));
            using var response = await CreateClient().SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            var mediaType = response.Content.Headers.ContentType?.MediaType;
            _logger.LogInformation("影片项目快照回执 run={RunId} status={Status} mediaType={MediaType}", run.Id, (int)response.StatusCode, mediaType);
            if (response.StatusCode is HttpStatusCode.NotModified or HttpStatusCode.NotFound) return;
            response.EnsureSuccessStatusCode();
            if (mediaType != "application/octet-stream" || response.Content.Headers.ContentLength is not long length
                || length <= 0 || length > QuickCreationFilmCheckpointStorage.MaxSnapshotBytes)
                throw new InvalidDataException("Invalid film project snapshot response");
            var expected = response.Headers.TryGetValues("X-Content-Sha256", out var hash) ? hash.SingleOrDefault() : null;
            var scenes = ReadCount(response, "X-Completed-Scenes");
            var clips = ReadCount(response, "X-Narration-Clips");
            var incomplete = ReadCount(response, "X-Incomplete-Scene");
            if (scenes is not (>= 0 and <= 160) || clips is not (>= 0 and <= 160) || scenes + clips == 0)
                throw new InvalidDataException("Invalid film project snapshot counts");
            await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
            var bytes = new byte[(int)length];
            await stream.ReadExactlyAsync(bytes, timeout.Token);
            var digest = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
            if (!string.Equals(expected, digest, StringComparison.Ordinal))
                throw new InvalidDataException("Invalid film project snapshot hash");
            await _filmCheckpoints.SaveAsync(run, bytes, digest,
                new FilmProjectCheckpointSummary(scenes.Value, clips.Value,
                    incomplete >= 1 && incomplete <= scenes + 1 && scenes < 100 ? incomplete : null),
                UtcNow(), timeout.Token);
        }
        catch (Exception error) when (!ct.IsCancellationRequested)
        {
            _logger.LogWarning("影片项目快照无法保存在云端 run={RunId} error={ErrorType}", run.Id, error.GetType().Name);
        }
    }

    private static int? ReadCount(HttpResponseMessage response, string header) =>
        response.Headers.TryGetValues(header, out var values) && int.TryParse(values.SingleOrDefault(), out var count) ? count : null;

    private async Task RestoreFilmProjectIfNeededAsync(OpenDesignTransportResolution transport, DesignArtifactRun run, CancellationToken ct)
    {
        if (_filmCheckpoints is null || run.QuickCreation?.BrowserFilm != true || run.ResumeFilmFromRunId is null) return;
        var parent = await _filmCheckpoints.FindParentAsync(run, ct);
        if (parent is null || QuickCreationFilmCheckpointStorage.Available(parent) is not { } checkpoint) return;
        var (native, _) = await ReadNativeFilmProjectAsync(transport, parent.Id, ct);
        if (native is not null && native.CompletedScenes >= checkpoint.CompletedScenes
            && native.NarrationClips >= checkpoint.NarrationClips) return;
        await RestoreSavedProjectAsync(transport, parent, checkpoint, run.Id, ct);
    }

    internal static bool NeedsFilmSlotTransfer(DesignArtifactRun run, IReadOnlyList<Uri> slots) =>
        run.ArtifactType == DesignArtifactTypes.CodeFilm && run.Operation == DesignArtifactOperations.Generate
        && run.Runtime == DesignArtifactRuntimes.OpenDesign && run.QuickCreation?.BrowserFilm == true
        && run.ResumeFilmFromRunId != null && run.CodeFilmRuntimeSlot != null
        && run.WorkspaceResultAssetKey == null && !slots.Any(slot => slot.AbsoluteUri == run.CodeFilmRuntimeSlot);

    internal async Task RestoreRetiredFilmSlotAsync(DesignArtifactRun run, DesignArtifactRun? parent, Uri? claimedSlot,
        CancellationToken ct)
    {
        const string unavailable = "未能在新的执行服务恢复原进度。请稍后再续做，或用原稿重新排队。";
        var slots = OpenDesignTransportResolver.CodeFilmSlots(_configuration);
        if (_filmCheckpoints == null || !NeedsFilmSlotTransfer(run, slots)
            || (claimedSlot == null ? slots.Count != 0 : !slots.Contains(claimedSlot))
            || parent == null || parent.Id != run.ResumeFilmFromRunId || parent.Id == run.Id
            || parent.UserId != run.UserId || parent.Instruction != run.Instruction
            || parent.ArtifactType != DesignArtifactTypes.CodeFilm || parent.Runtime != run.Runtime
            || parent.QuickCreation?.BrowserFilm != true || parent.CodeFilmRuntimeSlot != run.CodeFilmRuntimeSlot
            || QuickCreationFilmCheckpointStorage.Available(parent) is not { } checkpoint
            || (checkpoint.CompletedScenes <= 0 && checkpoint.NarrationClips <= 0))
            throw new InvalidOperationException(unavailable);

        var transport = OpenDesignTransportResolver.ResolveForCodeFilmSlot(_configuration, claimedSlot?.AbsoluteUri);
        if (transport.Transport != OpenDesignTransport.Service || transport.Problem != null
            || transport.BaseUrl == null || transport.ApiKey == null)
            throw new InvalidOperationException(unavailable);

        // 即使新服务已有相同幕数，也须解密并校验原任务的快照。导入可能保留本地进度，
        // 因此按完整内容摘要复核，不能仅凭 204 或分镜计数改写执行槽。
        await RestoreSavedProjectAsync(transport, parent, checkpoint, run.Id, ct);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(ProbeTimeout);
        using var request = new HttpRequestMessage(HttpMethod.Get,
            Endpoint(transport, $"v1/tasks/{Uri.EscapeDataString(parent.Id)}/film-project?snapshot=true"));
        request.Headers.IfNoneMatch.Add(new EntityTagHeaderValue($"\"{checkpoint.ContentSha256}\""));
        Authorize(request, transport);
        using var response = await CreateClient().SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        _logger.LogInformation("新执行槽核对影片快照 run={RunId} parent={ParentRunId} status={Status}",
            run.Id, parent.Id, (int)response.StatusCode);
        if (response.StatusCode != HttpStatusCode.NotModified || QuickCreationFilmCheckpointStorage.Available(parent) == null)
            throw new InvalidOperationException(unavailable);
    }

    private async Task RestoreSavedProjectAsync(OpenDesignTransportResolution transport, DesignArtifactRun parent,
        QuickCreationFilmCheckpoint checkpoint, string requestingRunId, CancellationToken ct)
    {
        if (_filmCheckpoints == null) return;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromMinutes(2));
        var bytes = await _filmCheckpoints.ReadAsync(parent, timeout.Token)
            ?? throw new InvalidOperationException("暂时无法取回已保存的分镜，稍后可再次续做");
        using var request = new HttpRequestMessage(HttpMethod.Put,
            Endpoint(transport, $"v1/tasks/{Uri.EscapeDataString(parent.Id)}/film-project"))
        {
            Content = new ByteArrayContent(bytes),
        };
        request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        request.Headers.Add("X-Content-Sha256", checkpoint.ContentSha256);
        request.Headers.Add("X-Film-Captured-At", new DateTimeOffset(checkpoint.CapturedAt.ToUniversalTime())
            .ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture));
        Authorize(request, transport);
        using var response = await CreateClient().SendAsync(request, timeout.Token);
        _logger.LogInformation("取回影片分镜回执 run={RunId} parent={ParentRunId} status={Status}", requestingRunId, parent.Id, (int)response.StatusCode);
        if (response.StatusCode != HttpStatusCode.NoContent)
            throw new InvalidOperationException("暂时无法取回已保存的分镜，稍后可再次续做");
    }

    internal sealed record FilmSceneProgress(int Index, string Status, string? PreviewRevision);

    internal async Task<IReadOnlyList<FilmSceneProgress>?> ReadFilmSceneProgressAsync(DesignArtifactRun run, CancellationToken ct)
    {
        var bytes = await ReadFilmPreviewAsync(run, "", 8192, ct);
        if (bytes == null) return null;
        try
        {
            using var doc = JsonDocument.Parse(bytes);
            if (!doc.RootElement.TryGetProperty("scenes", out var array) || array.ValueKind != JsonValueKind.Array
                || array.GetArrayLength() > 40) return null;
            var rows = JsonSerializer.Deserialize<FilmSceneProgress[]>(array, QuickCreationBrowserPlayback.CompactJsonOptions);
            return rows?.Where(row => row.Index is >= 1 and <= 40
                && row.Status is "waiting" or "drawn" or "voicing" or "ready"
                && (row.PreviewRevision == null || IsFilmPreviewRevision(row.PreviewRevision))).ToArray();
        }
        catch (JsonException)
        {
            return null;
        }
    }

    internal static bool IsFilmPreviewRevision(string? value) =>
        value is { Length: 64 } && value.All(Uri.IsHexDigit);

    internal async Task<byte[]?> ReadFilmSceneAsync(DesignArtifactRun run, int scene, string revision, CancellationToken ct)
    {
        if (scene is < 1 or > 40 || !IsFilmPreviewRevision(revision)) return null;
        var bytes = await ReadFilmPreviewAsync(run, $"?scene={scene}&revision={revision}", 2 * 1024 * 1024 + 1, ct);
        return bytes is { Length: > 0 } && Convert.ToHexString(SHA256.HashData(bytes)).Equals(revision, StringComparison.OrdinalIgnoreCase)
            ? bytes : null;
    }

    // 回收后仅在执行端明确缺失时恢复项目。分镜并发读取共用一道限流，避免同时解密多份大型草稿。
    private static readonly SemaphoreSlim PausedPreviewRestore = new(1, 1);

    private async Task<byte[]?> ReadFilmPreviewAsync(DesignArtifactRun run, string query, int limit, CancellationToken ct,
        bool allowRestore = true)
    {
        var retained = run.IsPausedByOwner();
        var saved = retained ? QuickCreationFilmCheckpointStorage.Available(run) : null;
        if (retained && run.BrowserFilmCheckpoint != null && saved == null) return null;
        var transport = OpenDesignTransportResolver.ResolveForCodeFilmSlot(_configuration, run.CodeFilmRuntimeSlot);
        // 原槽已从配置中移除时，仍可在当前项目的执行服务恢复云端草稿。
        if (transport.Problem != null && saved != null && run.CodeFilmRuntimeSlot != null)
            transport = OpenDesignTransportResolver.Resolve(_configuration);
        if (transport.Transport != OpenDesignTransport.Service || transport.Problem != null
            || transport.BaseUrl == null || transport.ApiKey == null) return null;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(2));
        var suffix = retained ? (query.Length == 0 ? "?" : "&") + "retained=true" : "";
        using var request = new HttpRequestMessage(HttpMethod.Get,
            Endpoint(transport, $"v1/tasks/{Uri.EscapeDataString(run.Id)}/film-preview{query}{suffix}"));
        if (retained)
            request.Headers.Add("X-Film-Owner-Sha256", Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(run.UserId))).ToLowerInvariant());
        Authorize(request, transport);
        try
        {
            using var response = await CreateClient().SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if (allowRestore && retained && response.StatusCode == HttpStatusCode.NotFound && _filmCheckpoints != null
                && saved is { CompletedScenes: > 0 } checkpoint)
            {
                // 等待并发名额、探测本地工程、取回云端草稿各自计时，用户离开时仍会取消整个请求。
                if (!await PausedPreviewRestore.WaitAsync(ProbeTimeout, ct)) return null;
                try
                {
                    // 过期版本的单幕也会得到 404。先查询工程，不能用旧云端副本覆盖本地更新。
                    var (local, missing) = await ReadNativeFilmProjectAsync(transport, run.Id, ct);
                    if (missing) await RestoreSavedProjectAsync(transport, run, checkpoint, run.Id, ct);
                    else if (local == null) return null;
                }
                finally { PausedPreviewRestore.Release(); }
                return await ReadFilmPreviewAsync(run, query, limit, ct, allowRestore: false);
            }
            if (!response.IsSuccessStatusCode || response.Content.Headers.ContentLength >= limit) return null;
            await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
            var buffer = new byte[limit];
            var size = await stream.ReadAtLeastAsync(buffer, limit, false, timeout.Token);
            return size < limit ? buffer.AsSpan(0, size).ToArray() : null;
        }
        catch (Exception error) when (error is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            _logger.LogWarning("暂时无法读取分镜预览 run={RunId} reason={Reason}", run.Id, error.GetType().Name);
            return null;
        }
    }

    internal sealed record FilmProjectCheckpointSummary(int CompletedScenes, int NarrationClips, int? IncompleteScene);

    // ───────────────────────── 能力探针 ─────────────────────────

    public async Task<DesignArtifactProviderProbeResult> ProbeAsync(string userId, CancellationToken ct)
    {
        var transport = OpenDesignTransportResolver.Resolve(_configuration);
        if (transport.Problem != null || transport.BaseUrl == null || transport.ApiKey == null)
        {
            _logger.LogWarning("设计执行服务的部署配置不完整 transport=service problem={Problem}", transport.Problem ?? MissingConfigurationReason);
            return new DesignArtifactProviderProbeResult(false, false, false, IncompleteConfigurationReason);
        }

        return Logged(await ProbeCapabilitiesAsync(transport, ct));
    }

    internal async Task<bool> ProbeCodeFilmSlotAsync(Uri slot, CancellationToken ct)
    {
        var transport = OpenDesignTransportResolver.Resolve(_configuration);
        if (transport.Transport != OpenDesignTransport.Service || transport.Problem != null || transport.ApiKey == null)
            return false;
        return (await ProbeCapabilitiesAsync(transport with { BaseUrl = slot }, ct)).AcceptingTasks;
    }

    private async Task<ProbeVerdict> ProbeCapabilitiesAsync(OpenDesignTransportResolution transport, CancellationToken ct)
    {
        using var timeout = new CancellationTokenSource(ProbeTimeout);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
        try
        {
            // 查能力是匿名接口：不带密钥，探针路径上不多暴露一次凭据。
            using var request = new HttpRequestMessage(HttpMethod.Get, Endpoint(transport, "v1/capabilities"));
            using var response = await CreateClient().SendAsync(request, linked.Token);
            var text = await response.Content.ReadAsStringAsync(linked.Token);
            if (!response.IsSuccessStatusCode)
            {
                return Unavailable(
                    "设计执行服务暂时回报不了自身状态，OpenDesign 暂不可用：请稍后重试；持续出现请管理员查看设计执行服务的状态",
                    $"capabilities status={(int)response.StatusCode} baseUrl={transport.BaseUrl}");
            }
            return MapCapabilities(text, transport.BaseUrl!);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return Unavailable(
                "设计执行服务没有及时回报自身状态，OpenDesign 暂不可用：等它恢复即可，无需处理；持续出现请管理员查看设计执行服务是否在运行",
                $"capabilities timeout={(int)ProbeTimeout.TotalSeconds}s baseUrl={transport.BaseUrl}");
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException)
        {
            return Unavailable(
                "MAP 连不上设计执行服务，OpenDesign 暂不可用：请管理员检查设计执行服务是否在运行，必要时把 OpenDesign 切回经 CDS 会话的旧路径",
                $"capabilities error={ex.GetType().Name} baseUrl={transport.BaseUrl}");
        }
    }

    private const string MissingConfigurationReason =
        "部署配置没有给出设计执行服务的地址与密钥（DesignRuntime:OpenDesign:BaseUrl 与 ApiKey）";

    /// <summary>能力原因会经公开的能力接口展示给普通用户：只说结果与下一步，配置键与地址只进日志。</summary>
    private const string IncompleteConfigurationReason =
        "OpenDesign 直连设计执行服务所需的部署配置不完整，暂不可用：请管理员补齐设计执行服务的地址与内部密钥，或把 OpenDesign 切回经 CDS 会话的旧路径";

    /// <summary>
    /// 探针结论：<see cref="Result"/> 的 Reason 会经公开能力接口与 RUNTIME_NOT_READY 交给普通用户，
    /// 只写结果与下一步；HTTP 状态、协议名、服务原文、内部地址放 <see cref="Diagnostic"/>，只进日志。
    /// </summary>
    internal sealed record ProbeVerdict(
        DesignArtifactProviderProbeResult Result, string? Diagnostic, bool AcceptingTasks = false);

    private static ProbeVerdict Unavailable(string userReason, string diagnostic) =>
        new(new DesignArtifactProviderProbeResult(Configured: true, Healthy: false, Enabled: false, Reason: userReason), diagnostic);

    private DesignArtifactProviderProbeResult Logged(ProbeVerdict verdict)
    {
        if (verdict.Diagnostic != null)
            _logger.LogWarning("设计执行服务暂不可用 transport=service reason={Reason} diagnostic={Diagnostic}",
                verdict.Result.Reason, verdict.Diagnostic);
        return verdict.Result;
    }

    /// <summary>
    /// 能力描述 → 目录事实。判据：协议对得上且服务自报健康就可用；忙（busy / acceptingTasks=false）
    /// 不算不可用——隔离方案 A 下一个实例一次只跑一个任务，新任务排队等它就行。
    /// </summary>
    internal static ProbeVerdict MapCapabilities(string json, Uri baseUrl)
    {
        JsonObject? capabilities;
        try
        {
            capabilities = JsonNode.Parse(json) as JsonObject;
        }
        catch (JsonException)
        {
            capabilities = null;
        }
        if (capabilities == null)
        {
            return Unavailable(
                "设计执行服务回报的状态无法识别，OpenDesign 暂不可用：请管理员核对设计执行服务的地址配置与部署版本",
                $"capabilities not a JSON object baseUrl={baseUrl}");
        }

        var protocol = ReadString(capabilities, "protocol");
        if (!string.Equals(protocol, ExecutorProtocol, StringComparison.Ordinal))
        {
            return Unavailable(
                "设计执行服务与 MAP 的版本不一致，OpenDesign 暂不可用：请管理员把设计执行服务部署成与 MAP 同一版本",
                $"protocol={protocol ?? "missing"} expected={ExecutorProtocol} baseUrl={baseUrl}");
        }

        if (capabilities["healthy"]?.GetValueKind() != JsonValueKind.True)
        {
            var reason = capabilities["reason"] as JsonObject;
            var serviceMessage = ReadString(reason, "message");
            var code = ReadString(reason, "code");
            // 服务原文（错误码、引擎与镜像细节）只进日志；给用户的一句按「等一等」与「要人处理」两类说。
            var transient = code is "engine_starting" or "engine_restarting";
            return Unavailable(
                transient
                    ? "设计执行服务正在启动设计引擎，OpenDesign 暂不可用：等它就绪即可，无需处理，稍后重试"
                    : "设计执行服务自报暂不可用，OpenDesign 暂不可用：请稍后重试；持续出现请管理员查看设计执行服务的状态",
                $"unhealthy code={code ?? "unknown"} message={serviceMessage ?? "none"} baseUrl={baseUrl}");
        }

        return new ProbeVerdict(
            new DesignArtifactProviderProbeResult(Configured: true, Healthy: true, Enabled: true, Reason: null),
            null,
            AcceptingTasks: capabilities["acceptingTasks"]?.GetValueKind() == JsonValueKind.True);
    }

    // ───────────────────────── 执行 ─────────────────────────

    public async IAsyncEnumerable<DesignArtifactExecutorChunk> ExecuteAsync(
        DesignArtifactRun run,
        string? currentHtml,
        [EnumeratorCancellation] CancellationToken ct)
    {
        // 结果包已经提交过（worker 在 done 与落库之间重启）：直接交付，不再花一次模型的钱。
        if (!string.IsNullOrWhiteSpace(run.WorkspaceResultAssetKey))
        {
            var recovered = await _workspaceBroker.ReadResultAsync(run.Id, CancellationToken.None);
            yield return new DesignArtifactExecutorChunk("delta", recovered.IndexHtml, recovered.Files);
            yield break;
        }

        var transport = run.ArtifactType == DesignArtifactTypes.CodeFilm
            ? OpenDesignTransportResolver.ResolveForCodeFilmSlot(_configuration, run.CodeFilmRuntimeSlot)
            : OpenDesignTransportResolver.Resolve(_configuration);
        _logger.LogInformation(
            "OpenDesign 设计任务开始执行 transport={Transport} run={RunId} operation={Operation} baseUrl={BaseUrl}",
            TransportLogName, run.Id, run.Operation, transport.BaseUrl);
        if (transport.Problem != null || transport.BaseUrl == null || transport.ApiKey == null)
            throw ServiceFailure(
                "OpenDesign 直连设计执行服务所需的部署配置不完整",
                "本次任务没有开始生成",
                "请管理员补齐设计执行服务的地址与内部密钥，或把 OpenDesign 切回经 CDS 会话的旧路径",
                ("code", "transport_configuration_incomplete"), ("transport", TransportLogName),
                ("problem", transport.Problem ?? MissingConfigurationReason));

        await RestoreFilmProjectIfNeededAsync(transport, run, ct);
        var workspace = await _workspaceBroker.PrepareForDirectGatewayAsync(run, currentHtml, CancellationToken.None);
        var ticketExpiresAt = run.RuntimeTicketExpiresAt ?? UtcNow().Add(FallbackTicketTtl);
        // 排队不能把票据耗光：任务真正开跑时，票据至少还要够它跑满上限。
        var codeFilm = run.ArtifactType == DesignArtifactTypes.CodeFilm;
        var timeoutSeconds = codeFilm
            ? run.QuickCreation?.FilmTimeoutSeconds ?? 3300 : TaskTimeoutSeconds;
        var queueDeadline = ticketExpiresAt - TimeSpan.FromSeconds(timeoutSeconds) - TicketSafetyMargin;
        const int attempt = 1;
        var requestBody = BuildTaskRequest(run, workspace, attempt, timeoutSeconds);
        var translator = new OpenDesignEventTranslator(run.Operation == DesignArtifactOperations.Edit, run.Progress, codeFilm);
        var accepted = false;
        // 提交请求一旦发出，服务就可能已经接下任务——哪怕 MAP 没等到 202（调用方取消、响应丢失、超时）。
        // 收尾时按「可能已接单」处理，否则服务唯一的执行位会被一个已被放弃的任务白占到超时。
        var dispatched = false;
        var remoteTerminal = false;
        var queuedSince = UtcNow();
        DateTime? unavailableSince = null;
        string? observedModel = null;

        try
        {
            while (true)
            {
                dispatched = true;
                var submit = await SubmitOnceAsync(transport, run.Id, requestBody, ct);
                if (submit.Kind == SubmitKind.Accepted)
                {
                    accepted = true;
                    _logger.LogInformation(
                        "设计执行服务已接下任务 transport={Transport} run={RunId} replayed={Replayed} queuedSeconds={QueuedSeconds}",
                        TransportLogName, run.Id, submit.Replayed, (int)(UtcNow() - queuedSince).TotalSeconds);
                    break;
                }

                if (submit.Kind == SubmitKind.Busy)
                {
                    // 服务能回「忙」就说明它是通的：不可用窗口只量连续不可用的时长，排队由 queueDeadline 兜住。
                    unavailableSince = null;
                    var wait = submit.RetryAfter;
                    if (UtcNow() + wait > queueDeadline)
                        throw ServiceFailure(
                            $"设计执行服务在 {(int)Math.Ceiling((UtcNow() - queuedSince).TotalMinutes)} 分钟里一直在处理其他任务",
                            "本次任务排不上号，已停止等待、没有开始生成",
                            "稍后重新发起；高峰期持续排队请管理员评估设计执行服务的并发容量",
                            ("transport", TransportLogName), ("code", submit.Code), ("queuedSeconds", (int)(UtcNow() - queuedSince).TotalSeconds));
                    yield return new DesignArtifactExecutorChunk(
                        "phase",
                        BusyPhase(submit.Slot, wait, UtcNow() - queuedSince),
                        Progress: translator.Progress,
                        PhaseCode: DesignArtifactPhaseCodes.WaitingCapacity);
                    await Delay(wait, ct);
                    continue;
                }

                if (submit.Kind == SubmitKind.Unavailable)
                {
                    unavailableSince ??= UtcNow();
                    var wait = submit.RetryAfter;
                    if (UtcNow() - unavailableSince.Value + wait > MaxUnavailableWait
                        || UtcNow() + wait > queueDeadline)
                        throw ServiceFailure(
                            $"设计执行服务在 {(int)MaxUnavailableWait.TotalMinutes} 分钟内一直没有恢复接单",
                            "本次任务没有开始生成",
                            "等服务恢复后重新发起；持续出现请管理员查看设计执行服务的日志",
                            ("transport", TransportLogName), ("code", submit.Code), ("status", submit.Status),
                            ("service", Truncate(submit.ServiceMessage, 240)), ("baseUrl", transport.BaseUrl));
                    yield return new DesignArtifactExecutorChunk(
                        "phase",
                        submit.Code switch
                        {
                            SubmitTimeoutCode => $"设计执行服务在 {(int)RequestTimeout.TotalSeconds} 秒内没有回应这次提交，约 {(int)wait.TotalSeconds} 秒后重试",
                            SubmitConnectionLostCode => $"与设计执行服务的连接在提交时中断，约 {(int)wait.TotalSeconds} 秒后重新提交（同一任务重复提交不会重复生成）",
                            "engine_starting" or "engine_restarting" => $"设计执行服务正在准备引擎，约 {(int)wait.TotalSeconds} 秒后重试提交",
                            _ => $"设计执行服务暂时不能接单，约 {(int)wait.TotalSeconds} 秒后重试提交（同一任务重复提交不会重复生成）",
                        },
                        Progress: translator.Progress,
                        PhaseCode: DesignArtifactPhaseCodes.ServiceRecovering);
                    await Delay(wait, ct);
                    continue;
                }

                throw submit.Failure!;
            }

            var eventsDeadline = UtcNow() + TimeSpan.FromSeconds(timeoutSeconds) + EventGrace;
            var afterSeq = 0L;
            var consecutiveFailures = 0;
            Exception? streamFailure = null;
            while (streamFailure == null)
            {
                if (UtcNow() >= eventsDeadline)
                {
                    streamFailure = OpenDesignFailureMessage.Failure(
                        OpenDesignFailureStage.Deadline(TimeSpan.FromSeconds(timeoutSeconds)),
                        remoteReason: null, remoteCode: codeFilm ? "open_design_run_timeout" : null, codeFilm: codeFilm);
                    break;
                }

                var open = await OpenEventStreamAsync(transport, run.Id, afterSeq, ct);
                if (open.Failure != null)
                {
                    streamFailure = open.Failure;
                    break;
                }
                if (open.Session == null)
                {
                    consecutiveFailures++;
                    if (consecutiveFailures >= MaxConsecutiveStreamFailures)
                    {
                        streamFailure = StreamBroken(consecutiveFailures, open.Error);
                        break;
                    }
                    await Delay(ReconnectBackoff(consecutiveFailures), ct);
                    continue;
                }

                using var session = open.Session;
                var sawEvent = false;
                Exception? breakError = null;
                while (true)
                {
                    var idle = Min(StreamIdleTimeout, eventsDeadline - UtcNow());
                    if (idle <= TimeSpan.Zero) break;
                    var read = await session.ReadAsync(idle, ct);
                    if (read.Event == null)
                    {
                        breakError = read.Error;
                        break;
                    }

                    var evt = read.Event;
                    // 同一 taskId 的事件序号跨 attempt 连续：只认本次这一次尝试的事件。
                    if (evt.Attempt != attempt) { afterSeq = Math.Max(afterSeq, evt.Seq); continue; }
                    afterSeq = Math.Max(afterSeq, evt.Seq);
                    sawEvent = true;
                    consecutiveFailures = 0;
                    // 每个有限阶段事件都从短期 grant 的 CallCount 同步一次真实累计调用数。
                    // 不能只在首次识别模型时观察：一个 OpenDesign 任务会在后续审查与修复阶段
                    // 继续调用模型，首次快照通常只有 1。status 只由运行时阶段迁移产生，数量有界；
                    // text_delta/preview 不触发查询，避免随高频内容事件放大网关读取。
                    if (evt.Type is OpenDesignEventTranslator.Done or OpenDesignEventTranslator.Status)
                    {
                        var usage = await ObserveGrantUsageAsync(
                            workspace.ModelGrantId,
                            run,
                            CancellationToken.None);
                        if (usage is not null
                            && !string.IsNullOrWhiteSpace(usage.Model)
                            && !string.Equals(observedModel, usage.Model, StringComparison.Ordinal))
                        {
                            observedModel = usage.Model;
                            yield return new DesignArtifactExecutorChunk(
                                "model",
                                usage.Model,
                                ResolvedModel: new DesignArtifactResolvedModel(
                                    usage.Model,
                                    string.IsNullOrWhiteSpace(usage.Platform) ? "LLMGW" : usage.Platform));
                        }
                    }
                    switch (evt.Type)
                    {
                        case OpenDesignEventTranslator.Done:
                            remoteTerminal = true;
                            if (run.QuickCreation?.BrowserFilm == true)
                                await PersistFilmProjectAsync(transport, run, CancellationToken.None);
                            var package = await _workspaceBroker.ReadResultAsync(run.Id, CancellationToken.None);
                            _logger.LogInformation(
                                "设计执行服务交回结果 transport={Transport} run={RunId} files={Files}",
                                TransportLogName, run.Id, package.Files.Count);
                            yield return new DesignArtifactExecutorChunk("delta", package.IndexHtml, package.Files);
                            yield break;
                        case OpenDesignEventTranslator.Error:
                            remoteTerminal = true;
                            var code = OpenDesignEventTranslator.ReadPayloadStableToken(evt.PayloadJson, "code");
                            _logger.LogWarning(
                                "设计执行服务报告任务失败 transport={Transport} run={RunId} code={Code} message={RemoteMessage}",
                                TransportLogName, run.Id, code ?? "unknown",
                                OpenDesignEventTranslator.ReadPayloadString(evt.PayloadJson, "message") ?? "unknown");
                            if (code == "task_cancelled")
                                throw new DesignArtifactExecutionCancelledException("设计执行服务报告本次任务已被取消，没有提交结果");
                            throw OpenDesignEventTranslator.RemoteFailure(evt.PayloadJson, codeFilm);
                        default:
                            if (evt.Type == OpenDesignEventTranslator.Status
                                && OpenDesignEventTranslator.ReadPayloadStableToken(evt.PayloadJson, "reason") == "code_film_workspace_retained")
                            {
                                await PersistFilmProjectAsync(transport, run, ct);
                                break;
                            }
                            var chunk = translator.ToChunk(evt.Type, evt.PayloadJson);
                            if (chunk != null) yield return chunk;
                            break;
                    }
                }

                // 连接断了（或服务在没发终态事件时关了流）：从最后一个序号续读。
                if (!sawEvent)
                {
                    consecutiveFailures++;
                    if (consecutiveFailures >= MaxConsecutiveStreamFailures)
                    {
                        streamFailure = StreamBroken(consecutiveFailures, breakError);
                        break;
                    }
                }
                _logger.LogInformation(
                    "设计执行服务事件流中断，按序号续读 transport={Transport} run={RunId} afterSeq={AfterSeq} reason={Reason}",
                    TransportLogName, run.Id, afterSeq, breakError?.GetType().Name ?? "stream_closed");
                await Delay(ReconnectBackoff(Math.Max(consecutiveFailures, 1)), ct);
            }

            var retainedFilm = await TryReadCommittedFilmAsync(run, ct);
            if (retainedFilm is null) throw streamFailure!;
            remoteTerminal = true;
            yield return retainedFilm;
        }
        finally
        {
            // 提交过、未见终态就退出（MAP 取消、提交结果不明、超时、读流失败）：请服务停掉任务并清空工作目录。
            // 服务其实没接下时取消返回 404，只记日志，无副作用；取消按 taskId 定位，碰不到别的任务。
            // 用 CancellationToken.None：这一步恰恰要在调用方已取消之后做完。
            if ((accepted || dispatched) && !remoteTerminal)
            {
                await CancelRemoteTaskAsync(transport, run.Id);
                // 读流异常时补取最后一次快照。用户暂停由调度方确认，已被撤销的执行许可不能再写入。
                if (accepted && !ct.IsCancellationRequested && _filmCheckpoints != null && run.QuickCreation?.BrowserFilm == true)
                {
                    using var save = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                    try { await PersistFilmProjectAsync(transport, run, save.Token); }
                    catch (Exception error) when (save.IsCancellationRequested)
                    {
                        _logger.LogWarning("断线后保存影片快照超时 run={RunId} error={ErrorType}", run.Id, error.GetType().Name);
                    }
                }
            }
            try
            {
                await _gatewayGrants.ObserveAsync(workspace.ModelGrantId, run, CancellationToken.None);
            }
            catch (Exception observationError)
            {
                _logger.LogWarning(
                    observationError,
                    "OpenDesign 任务短期网关凭据用量回写失败 run={RunId} grant={GrantId}",
                    run.Id,
                    workspace.ModelGrantId);
            }
            finally
            {
                try
                {
                    await _gatewayGrants.RevokeAsync(workspace.ModelGrantId, CancellationToken.None);
                }
                catch (Exception revocationError)
                {
                    _logger.LogWarning(
                        revocationError,
                        "OpenDesign 任务短期网关凭据撤销失败，凭据仍会按到期时间失效 run={RunId} grant={GrantId}",
                        run.Id,
                        workspace.ModelGrantId);
                }
            }
        }
    }

    private async Task<DesignArtifactExecutorChunk?> TryReadCommittedFilmAsync(DesignArtifactRun run, CancellationToken ct)
    {
        if (run.ArtifactType != DesignArtifactTypes.CodeFilm) return null;
        ct.ThrowIfCancellationRequested();
        try
        {
            var result = await _workspaceBroker.ReadResultAsync(run.Id, ct);
            if (result.Files.All(file => file.Path != (run.QuickCreation?.BrowserFilm == true ? "film-bundle.json" : "film.mp4"))) return null;
            _logger.LogInformation("已取回事件流中断前提交的原影片 run={RunId}", run.Id);
            return new DesignArtifactExecutorChunk("delta", result.IndexHtml, result.Files);
        }
        catch (Exception ex) when (ex is KeyNotFoundException or InvalidOperationException or IOException or HttpRequestException)
        {
            _logger.LogInformation(ex, "事件流中断后没有可读取的影片结果 run={RunId}", run.Id);
            return null;
        }
    }

    internal static JsonObject BuildTaskRequest(
        DesignArtifactRun run,
        PreparedDesignArtifactWorkspace workspace,
        int attempt,
        int timeoutSeconds) => new()
        {
            ["taskId"] = run.Id,
            ["attempt"] = attempt,
            ["transfer"] = new JsonObject
            {
                ["schemaVersion"] = DesignArtifactWorkspaceBroker.SchemaVersion,
                ["inputPackageUrl"] = workspace.InputPackageUrl,
                ["inputSha256"] = workspace.InputSha256,
                ["resultCommitUrl"] = workspace.ResultCommitUrl,
                ["transferToken"] = workspace.TransferToken,
                ["baseRevision"] = workspace.BaseRevision,
                ["maxInputBytes"] = workspace.MaxInputBytes,
                ["maxOutputBytes"] = workspace.MaxOutputBytes,
                ["maxPublicOutputBytes"] = workspace.MaxPublicOutputBytes ?? workspace.MaxOutputBytes,
                ["allowedOutputPaths"] = new JsonArray(workspace.AllowedOutputPaths.Select(path => (JsonNode?)path).ToArray()),
                // previewUrl 不传：服务按 resultCommitUrl 推导出同源的 /workspace/preview，与经 CDS 时一致。
            },
            ["model"] = new JsonObject
            {
                ["baseUrl"] = workspace.ModelBaseUrl,
                ["protocol"] = "openai",
                ["apiKey"] = workspace.ModelToken,
                ["model"] = workspace.Model,
                ["sourceSystem"] = "map",
                ["appCallerCode"] = DesignArtifactGatewayGrantService.CallerFor(run),
                ["userId"] = run.UserId,
                ["runId"] = run.Id,
            },
            ["timeoutSeconds"] = timeoutSeconds,
            ["envelope"] = run.ArtifactType == DesignArtifactTypes.CodeFilm
                ? new JsonObject { ["schemaVersion"] = "map-code-film-command-v1", ["runId"] = run.Id,
                    ["command"] = run.Instruction, ["resumeFilmFrom"] = run.ResumeFilmFromRunId,
                    ["retryFilmScene"] = run.RetryFilmSceneIndex,
                    ["filmRevision"] = run.QuickCreation?.Revision is { } revision
                        ? new JsonObject { ["scene"] = revision.Scene, ["scenes"] = revision.SceneCount, ["text"] = revision.Text } : null,
                    ["includeOpenDesignPrompt"] = run.QuickCreation?.FilmComparison == "charter-default",
                    ["browserFilm"] = run.QuickCreation is { BrowserFilm: true, TargetDurationSec: { } target, PlannedScenes: { } scenes } quick
                        ? new JsonObject { ["target"] = target, ["scenes"] = scenes, ["trial"] = quick.Trial, ["aspect"] = quick.Aspect, ["defaultCaptions"] = QuickCreationCatalog.ShowCaptionsByDefault(quick.TemplateId) } : null }
                : JsonNode.Parse(DesignArtifactPromptBuilder.BuildRemoteEnvelope(run)),
        };

    private async Task<DesignArtifactGatewayGrantUsage?> ObserveGrantUsageAsync(
        string grantId,
        DesignArtifactRun run,
        CancellationToken ct)
    {
        try
        {
            return await _gatewayGrants.ObserveAsync(grantId, run, ct);
        }
        catch (Exception error)
        {
            _logger.LogWarning(
                error,
                "OpenDesign 任务模型用量同步暂时失败，任务继续执行 run={RunId} grant={GrantId}",
                run.Id,
                grantId);
            return null;
        }
    }

    private static string BusyPhase(string? slot, TimeSpan wait, TimeSpan queued)
    {
        var seconds = (int)Math.Ceiling(wait.TotalSeconds);
        var what = slot == "resetting"
            ? "设计执行服务正在清理上一个任务的工作目录"
            : "设计执行服务正在处理另一个任务";
        return queued.TotalSeconds >= 1
            ? $"{what}，约 {seconds} 秒后重试（已排队 {(int)queued.TotalSeconds} 秒）"
            : $"{what}，约 {seconds} 秒后重试";
    }

    private static TimeSpan ReconnectBackoff(int failures) =>
        TimeSpan.FromSeconds(Math.Min(10, failures * 2));

    private static TimeSpan Min(TimeSpan left, TimeSpan right) => left < right ? left : right;

    private static InvalidOperationException StreamBroken(int failures, Exception? error) => ServiceFailure(
        $"MAP 连续 {failures} 次没能从设计执行服务读到本次任务的进度",
        "本次生成已停止等待，服务侧的任务会被取消",
        "重新发起一次；反复出现请管理员查看设计执行服务是否在重启、MAP 到它的网络是否稳定",
        ("transport", TransportLogName), ("lastError", error?.GetType().Name));

    /// <summary>
    /// 传输面（HTTP 层）失败交给用户的那句话：外因在前（谁做了什么）→ 于是怎样 → 下一步。
    /// 技术细节（传输面、HTTP 状态、协议错误码、服务原文、内部地址与配置键）不进用户读的那句话——
    /// worker 会把 Message 原样存成任务的用户可见错误——而是挂在 InnerException 上，由 worker 的
    /// LogError(ex, ...) 连同异常链记进日志，与 CDS 路径的 <see cref="OpenDesignFailureMessage"/> 同一口径。
    /// </summary>
    internal static InvalidOperationException ServiceFailure(
        string whoDidWhat,
        string impact,
        string nextStep,
        params (string Key, object? Value)[] technical)
    {
        var details = string.Join(" · ", technical
            .Where(item => item.Value != null && !string.IsNullOrWhiteSpace(item.Value.ToString()))
            .Select(item => $"{item.Key}={item.Value}"));
        var code = technical.FirstOrDefault(item => item.Key == "code").Value?.ToString();
        return new InvalidOperationException(
            $"网页生成失败：{whoDidWhat}，{impact}。下一步：{nextStep}。",
            details.Length > 0 ? new OpenDesignRemoteDiagnosticException(code, details) : null);
    }

    // ───────────────────────── 提交 ─────────────────────────

    private enum SubmitKind
    {
        Accepted,
        Busy,
        Unavailable,
        Failed,
    }

    private sealed record SubmitOutcome(
        SubmitKind Kind,
        bool Replayed = false,
        TimeSpan RetryAfter = default,
        string? Code = null,
        string? Slot = null,
        string? ServiceMessage = null,
        int Status = 0,
        InvalidOperationException? Failure = null);

    private async Task<SubmitOutcome> SubmitOnceAsync(
        OpenDesignTransportResolution transport,
        string runId,
        JsonObject body,
        CancellationToken ct)
    {
        using var timeout = new CancellationTokenSource(RequestTimeout);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
        HttpResponseMessage response;
        string text;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, Endpoint(transport, "v1/tasks"))
            {
                Content = new StringContent(body.ToJsonString(JsonOptions), Encoding.UTF8, "application/json"),
            };
            Authorize(request, transport);
            response = await CreateClient().SendAsync(request, linked.Token);
            text = await response.Content.ReadAsStringAsync(linked.Token);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            // 提交超时时服务可能已经接下了任务：下一次同 attempt、同内容的提交会得到 replayed，不会重跑。
            return new SubmitOutcome(SubmitKind.Unavailable, RetryAfter: TimeSpan.FromSeconds(DefaultUnavailableRetrySeconds),
                Code: SubmitTimeoutCode, ServiceMessage: $"提交在 {(int)RequestTimeout.TotalSeconds} 秒内没有回应");
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException)
        {
            // 与提交超时同理：请求可能已经到了服务、只是响应丢了。同一 taskId、同一 attempt、同一内容
            // 重交是幂等的（服务返回 replayed），所以按「暂时不可用」重试，而不是直接判失败——
            // 服务真的起不来时，由不可用等待上限兜住，最后如实报失败。
            _logger.LogWarning(ex, "提交设计任务时与设计执行服务的连接中断，按幂等重交重试 transport=service run={RunId} baseUrl={BaseUrl}", runId, transport.BaseUrl);
            return new SubmitOutcome(SubmitKind.Unavailable, RetryAfter: TimeSpan.FromSeconds(DefaultUnavailableRetrySeconds),
                Code: SubmitConnectionLostCode, ServiceMessage: ex.GetType().Name);
        }

        using (response)
        {
            var status = (int)response.StatusCode;
            if (response.StatusCode is HttpStatusCode.Accepted or HttpStatusCode.OK)
            {
                var replayed = TryParse(text)?["replayed"]?.GetValueKind() == JsonValueKind.True;
                return new SubmitOutcome(SubmitKind.Accepted, Replayed: replayed);
            }

            var parsed = TryParse(text);
            var error = parsed?["error"] as JsonObject;
            var code = ReadString(error, "code") ?? "unknown";
            var serviceMessage = ReadString(error, "message");
            var retryAfter = ReadRetryAfter(parsed, response);
            _logger.LogWarning(
                "设计执行服务拒绝了提交 transport=service run={RunId} status={Status} code={Code}", runId, status, code);

            if (status == 409 && code == "executor_busy")
            {
                var slot = (error?["details"] as JsonObject) is { } details ? ReadString(details, "slot") : null;
                return new SubmitOutcome(SubmitKind.Busy,
                    RetryAfter: retryAfter ?? TimeSpan.FromSeconds(DefaultBusyRetrySeconds), Code: code, Slot: slot, Status: status);
            }
            // 暂时性的 5xx（服务明说可重试，或代理层不带服务错误体的 502/503/504）：同一任务幂等重交，
            // 走与不可用相同的有上限等待，而不是当场判用户这次失败。判据与读事件共用一处。
            if (IsTransientServerFailure(status, error))
            {
                return new SubmitOutcome(SubmitKind.Unavailable,
                    RetryAfter: retryAfter ?? TimeSpan.FromSeconds(DefaultUnavailableRetrySeconds),
                    Code: code, ServiceMessage: serviceMessage, Status: status);
            }

            return new SubmitOutcome(SubmitKind.Failed, Failure: DescribeRejection(status, code, serviceMessage, transport));
        }
    }

    /// <summary>
    /// 一个 5xx 是不是暂时性的：提交与读事件的唯一判据。
    /// 带服务错误体时以服务自己声明的 <c>retryable</c> 为准（缺 API key 这类配置问题重试多少次都一样）；
    /// 不带错误体的 5xx 来自代理或网关层，请求可能已经到了服务，同一任务幂等重交 / 从 afterSeq 续读都是安全的。
    /// </summary>
    internal static bool IsTransientServerFailure(int status, JsonObject? error) =>
        status >= 500 && (error is null || error["retryable"]?.GetValueKind() == JsonValueKind.True);

    private static InvalidOperationException DescribeRejection(
        int status,
        string code,
        string? serviceMessage,
        OpenDesignTransportResolution transport)
    {
        (string Key, object? Value)[] technical =
        [
            ("code", code), ("transport", TransportLogName), ("status", status),
            ("service", Truncate(serviceMessage, 240)), ("baseUrl", transport.BaseUrl),
        ];
        return (status, code) switch
        {
            (401, _) => ServiceFailure(
                "设计执行服务拒绝了 MAP 的内部调用凭据",
                "本次任务没有开始生成",
                "请管理员核对 MAP 与设计执行服务使用的是否为同一把内部密钥",
                technical),
            (503, "api_key_not_configured") => ServiceFailure(
                "设计执行服务的部署缺少内部密钥",
                "它拒绝一切任务，本次没有开始生成",
                "请管理员补上内部密钥后重新部署设计执行服务",
                technical),
            (503, _) => ServiceFailure(
                "设计执行服务自报暂不能接任务",
                "本次任务没有开始生成",
                "请管理员按服务日志里的原因处理（通常是重建设计执行服务镜像）后重新发起",
                technical),
            (409, _) => ServiceFailure(
                "设计执行服务上已经有同一任务编号的另一次提交",
                "本次提交被拒收，没有重复生成",
                "重新发起一次任务",
                technical),
            (404, _) => ServiceFailure(
                "MAP 配置的设计执行服务地址上找不到任务接口",
                "本次任务没有开始生成",
                "请管理员核对设计执行服务的地址配置，以及它是否与 MAP 同一版本部署",
                technical),
            (400 or 413, _) => ServiceFailure(
                "设计执行服务认为 MAP 提交的任务不合协议约定",
                "本次任务没有开始生成，重试也不会通过",
                "请管理员核对 MAP 与设计执行服务是否为同一版本部署",
                technical),
            _ => ServiceFailure(
                "设计执行服务处理 MAP 的提交时出错",
                "本次任务没有开始生成",
                "重新发起一次；反复出现请管理员查看设计执行服务的日志",
                technical),
        };
    }

    private static TimeSpan? ReadRetryAfter(JsonObject? body, HttpResponseMessage response)
    {
        if (body?["retryAfterSeconds"] is JsonValue value && value.TryGetValue<double>(out var seconds) && seconds > 0)
            return TimeSpan.FromSeconds(Math.Min(seconds, 120));
        if (response.Headers.RetryAfter?.Delta is { } delta && delta > TimeSpan.Zero)
            return delta > TimeSpan.FromSeconds(120) ? TimeSpan.FromSeconds(120) : delta;
        return null;
    }

    // ───────────────────────── 读事件 ─────────────────────────

    private sealed record OpenOutcome(ServiceEventSession? Session, InvalidOperationException? Failure, Exception? Error);

    private async Task<OpenOutcome> OpenEventStreamAsync(
        OpenDesignTransportResolution transport,
        string runId,
        long afterSeq,
        CancellationToken ct)
    {
        using var timeout = new CancellationTokenSource(RequestTimeout);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
        var request = new HttpRequestMessage(
            HttpMethod.Get,
            Endpoint(transport, $"v1/tasks/{Uri.EscapeDataString(runId)}/events?afterSeq={afterSeq}"));
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
        Authorize(request, transport);
        HttpResponseMessage? response = null;
        try
        {
            response = await CreateClient().SendAsync(request, HttpCompletionOption.ResponseHeadersRead, linked.Token);
            if (response.IsSuccessStatusCode)
            {
                var stream = await response.Content.ReadAsStreamAsync(linked.Token);
                var session = new ServiceEventSession(request, response, stream);
                request = null!;
                response = null;
                return new OpenOutcome(session, null, null);
            }

            var status = (int)response.StatusCode;
            var text = await response.Content.ReadAsStringAsync(linked.Token);
            var error = TryParse(text)?["error"] as JsonObject;
            var code = ReadString(error, "code") ?? "unknown";
            // 判据与提交共用一处：暂时性的 5xx 走有上限的续读，服务明确答复不可重试的（如缺 API key）直接判失败。
            if (IsTransientServerFailure(status, error))
                return new OpenOutcome(null, null, new HttpRequestException($"HTTP {status} {code}"));
            return new OpenOutcome(null, status == 404 && code == "task_not_found"
                ? ServiceFailure(
                    "设计执行服务上已经查不到这次任务（多半是服务在任务进行中重启过）",
                    "本次生成的进度与结果都已丢失",
                    "重新发起一次；反复出现请管理员查看设计执行服务是否在反复重启",
                    ("code", code), ("transport", TransportLogName), ("status", status))
                : DescribeRejection(status, code, ReadString(error, "message"), transport), null);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return new OpenOutcome(null, null, new TimeoutException("events request timed out"));
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException)
        {
            return new OpenOutcome(null, null, ex);
        }
        finally
        {
            response?.Dispose();
            request?.Dispose();
        }
    }

    internal sealed record ServiceTaskEvent(long Seq, string Type, string PayloadJson, int Attempt);

    private sealed record ReadOutcome(ServiceTaskEvent? Event, Exception? Error);

    /// <summary>一条 SSE 长连接。服务每条事件的 data 是整条事件（seq / type / payload / attempt）。</summary>
    private sealed class ServiceEventSession : IDisposable
    {
        private readonly HttpRequestMessage _request;
        private readonly HttpResponseMessage _response;
        private readonly StreamReader _reader;

        internal ServiceEventSession(HttpRequestMessage request, HttpResponseMessage response, Stream stream)
        {
            _request = request;
            _response = response;
            _reader = new StreamReader(stream, Encoding.UTF8);
        }

        /// <summary>读下一条业务事件；连接结束、空闲超时或断开时返回无事件（附原因），由调用方续读。</summary>
        internal async Task<ReadOutcome> ReadAsync(TimeSpan idleTimeout, CancellationToken ct)
        {
            string? eventName = null;
            var data = new StringBuilder();
            try
            {
                while (true)
                {
                    using var idle = CancellationTokenSource.CreateLinkedTokenSource(ct);
                    idle.CancelAfter(idleTimeout);
                    var line = await _reader.ReadLineAsync(idle.Token);
                    if (line == null) return new ReadOutcome(null, null);
                    if (line.Length == 0)
                    {
                        if (data.Length > 0 && eventName != "keepalive")
                        {
                            var parsed = ParseEvent(data.ToString());
                            if (parsed != null) return new ReadOutcome(parsed, null);
                        }
                        eventName = null;
                        data.Clear();
                        continue;
                    }
                    if (line.StartsWith(':')) continue;
                    if (line.StartsWith("event:", StringComparison.Ordinal))
                        eventName = line[6..].Trim();
                    else if (line.StartsWith("data:", StringComparison.Ordinal))
                    {
                        if (data.Length > 0) data.Append('\n');
                        data.Append(line[5..].TrimStart());
                    }
                }
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                return new ReadOutcome(null, new TimeoutException("event stream idle"));
            }
            catch (Exception ex) when (ex is IOException or HttpRequestException or ObjectDisposedException)
            {
                return new ReadOutcome(null, ex);
            }
        }

        public void Dispose()
        {
            _reader.Dispose();
            _response.Dispose();
            _request.Dispose();
        }
    }

    internal static ServiceTaskEvent? ParseEvent(string data)
    {
        if (TryParse(data) is not { } root) return null;
        var type = ReadString(root, "type");
        if (string.IsNullOrWhiteSpace(type)) return null;
        var seq = root["seq"] is JsonValue seqValue && seqValue.TryGetValue<long>(out var parsedSeq) ? parsedSeq : 0;
        var attempt = root["attempt"] is JsonValue attemptValue && attemptValue.TryGetValue<int>(out var parsedAttempt)
            ? parsedAttempt
            : 1;
        var payload = root["payload"] is JsonObject payloadObject ? payloadObject.ToJsonString() : "{}";
        return new ServiceTaskEvent(seq, type, payload, attempt);
    }

    // ───────────────────────── 取消 ─────────────────────────

    private async Task CancelRemoteTaskAsync(OpenDesignTransportResolution transport, string runId)
    {
        if (transport.BaseUrl == null || transport.ApiKey == null) return;
        try
        {
            using var timeout = new CancellationTokenSource(CancelTimeout);
            using var request = new HttpRequestMessage(
                HttpMethod.Post,
                Endpoint(transport, $"v1/tasks/{Uri.EscapeDataString(runId)}/cancel"));
            Authorize(request, transport);
            using var response = await CreateClient().SendAsync(request, timeout.Token);
            _logger.LogInformation(
                "已请设计执行服务取消任务 transport=service run={RunId} status={Status}", runId, (int)response.StatusCode);
        }
        catch (Exception ex)
        {
            // 取消只是尽力而为：服务自己的 timeoutSeconds 到点也会停掉任务并清空目录。
            _logger.LogWarning(ex, "请设计执行服务取消任务失败，交由服务自身超时收尾 transport=service run={RunId}", runId);
        }
    }

    // ───────────────────────── 杂项 ─────────────────────────

    private HttpClient CreateClient() =>
        _httpClientFactory.CreateClient(OpenDesignTransportServiceCollectionExtensions.ServiceHttpClientName);

    private static Uri Endpoint(OpenDesignTransportResolution transport, string relative) =>
        new(new Uri(transport.BaseUrl!.ToString().TrimEnd('/') + "/"), relative);

    private static void Authorize(HttpRequestMessage request, OpenDesignTransportResolution transport) =>
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", transport.ApiKey);

    private static JsonObject? TryParse(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        try
        {
            return JsonNode.Parse(text) as JsonObject;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static string? ReadString(JsonObject? node, string field) =>
        node?[field] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    private static string? Truncate(string? value, int max) =>
        value == null ? null : value.Length <= max ? value : value[..max];
}
