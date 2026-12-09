namespace PrdAgent.Core.Models;

/// <summary>服务端冻结的快捷创作参数，供恢复任务、追溯风格和回看资料使用。</summary>
public sealed class QuickCreationInput
{
    public QuickCreationSource? Source { get; set; }
    /// <summary>来源网页当时是哪一版：发布的版本和它的更新时间</summary>
    public string? SourceRevisionId { get; set; }
    public DateTime? SourceVersionAt { get; set; }
    public string Aspect { get; set; } = QuickCreationAspect.Landscape;
    public string TemplateId { get; set; } = string.Empty;
    public string StyleSha256 { get; set; } = string.Empty;
    [System.Text.Json.Serialization.JsonIgnore]
    public QuickCreationUserStyle? UserStyle { get; set; }
    public string Ask { get; set; } = string.Empty;
    public List<string> AttachmentIds { get; set; } = new();
    /// <summary>其中哪些是服务端从涌现的方向放进来的。改一版时会重新放，不重复带</summary>
    public List<string>? CarriedAttachmentIds { get; set; }
    public string? BriefId { get; set; }
    public int? BriefRevision { get; set; }
    public const string BriefUserRequestsPath = "brief/user-requests.txt";
    public const string WorkspaceRequestPath = "brief/creation-request.txt";
    public bool UseWorkspaceRequest { get; set; }
    public string? BriefContentSource { get; set; }
    public string? BriefUserRequests { get; set; }
    public int? FilmTimeoutSeconds { get; set; }
    public int? TargetDurationSec { get; set; }
    public int? DurationChoiceSec { get; set; }
    public int? PlannedScenes { get; set; }
    public bool BrowserFilm { get; set; }
    public bool Trial { get; set; }
    public QuickCreationRevision? Revision { get; set; }
    public string? FilmComparison { get; set; }
    public QuickCreationNarrationChoice? Narration { get; set; }

    public QuickCreationInput ApproveTrial()
    {
        var resumed = (QuickCreationInput)MemberwiseClone();
        resumed.Trial = false;
        return resumed;
    }
}

public sealed record QuickCreationUserStyle(string Id, string Name, string Markdown, string Sha256);

/// <summary>个人风格库的一条记录，Id 为拥有者用户 ID；不随共享作品发布。</summary>
public sealed class QuickCreationStyleLibrary
{
    public string Id { get; set; } = string.Empty;
    public List<QuickCreationUserStyle> Styles { get; set; } = [];
}

public sealed record QuickCreationRevision(string ParentRunId, int Number, string RequestId, int Scene, int SceneCount, string Text);

public sealed record QuickCreationSource(string Kind, string Id, string Title, string? StoreId = null);

public static class QuickCreationAspect
{
    public const string Landscape = "landscape";
    public const string Portrait = "portrait";

    public static bool IsValid(string? aspect) => aspect is Landscape or Portrait;

    public static (int Width, int Height) Dimensions(string? aspect) =>
        aspect == Portrait ? (1080, 1920) : (1920, 1080);
}

public sealed class QuickCreationMedia
{
    public double DurationSec { get; set; }
    public int? SceneCount { get; set; }
    public bool HasAudio { get; set; }
    /// <summary>当前产物的场景音轨均核对为本轮 MAP 配音工具的输出。</summary>
    public bool PlatformNarration { get; set; }
    public long? BundleBytes { get; set; }
    public bool CaptionsBurnedIn { get; set; }
    public bool HasSubtitleFreePreview { get; set; }
    public List<QuickCreationCaption> Captions { get; set; } = new();
}

public sealed record QuickCreationCaption(double FromSec, double ToSec, string Text);

public sealed record QuickCreationNarrationChoice(string ProfileId, long ProfileRevision, string VoiceId, string VoiceName, double Speed);

public sealed record QuickCreationFilmCheckpoint(string AssetKey, string ContentSha256, DateTime CapturedAt,
    int CompletedScenes, int NarrationClips, int? IncompleteScene);

public sealed class QuickCreationNarrationMix
{
    public string Revision { get; set; } = Guid.NewGuid().ToString("N");
    public QuickCreationNarrationChoice Choice { get; set; } = null!;
    public string AssetKey { get; set; } = string.Empty;
    public double DurationSec { get; set; }
    public List<QuickCreationCaption> Captions { get; set; } = new();
    public string SceneSourcesSha256 { get; set; } = string.Empty;
    public List<string> SpeechLogIds { get; set; } = new();
}

public sealed class QuickCreationBrowserExport
{
    public string Status { get; set; } = "queued";
    public DateTime QueuedAt { get; set; } = DateTime.UtcNow;
    public string? Lease { get; set; }
    public DateTime? ExpiresAt { get; set; }
    public string? AssetKey { get; set; }
    public string? Error { get; set; }
}

public sealed record QuickCreationRunNote(
    string Id, string Text, DateTime CreatedAt, DateTime? DeliveredAt = null, int[]? Scenes = null);

public sealed class QuickCreationCoverAttempt
{
    public DateTime At { get; set; }
    public int Attempts { get; set; }
    public string Result { get; set; } = "";
    public int? HttpStatus { get; set; }
    public string? ContentSha256 { get; set; }
    public int? Scene { get; set; }
}

public sealed class QuickCreationExportAttempt
{
    public string Id { get; set; } = "";
    public DateTime StartedAt { get; set; }
    public DateTime EndedAt { get; set; }
    public int? HttpStatus { get; set; }
    public string? MediaType { get; set; }
    public long? ContentBytes { get; set; }
    public string? ResponseCode { get; set; }
    public string? ResponseStage { get; set; }
    public int? ResponseFrame { get; set; }
    public string? ContentSha256 { get; set; }
    public string Outcome { get; set; } = "no_response";
}
