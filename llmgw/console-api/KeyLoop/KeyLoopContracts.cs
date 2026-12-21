namespace PrdAgent.LlmGw.KeyLoop;

/// <summary>
/// 上游密钥闭环（B1–B7、B9）前后端契约模型。
/// 所有属性经全局 JsonNamingPolicy.CamelCase 序列化，与前端 keyLoopTypes.ts 一一对齐。
/// </summary>
public static class KeyLoopConstants
{
    public const string PurposeKeyVerification = "key-verification";
    public const string PurposeModelTest = "model-test";

    public const string RotationTestsCollection = "llmgw_key_rotation_tests";
    public const string RotationSlotsCollection = "llmgw_key_rotation_slots";
    public const string UpstreamEvidenceCollection = "llmgw_upstream_call_evidence";
    public const string ModelTestsCollection = "llmgw_model_tests";
    public const string KeyAlertsCollection = "llmgw_key_loop_alerts";
    public const string FallbackVerificationsCollection = "llmgw_key_verifications";

    public const int RetentionDays = 30;
    public const int DefaultVerifyIntervalMinutes = 30;
    public const int DefaultNotifyAfterFailures = 2;
    public const string DefaultNotifyTarget = "Owner 与 Admin";
    public const int TopScopeLimit = 10;
    public const int MaxRotationTestItems = 50;
    public const int MaxActiveRotationTestsPerTenant = 6;
    public const int RotationLeaseSliceItems = 10;
    public const int RotationConcurrency = 4;
    public const int RotationItemTimeoutSeconds = 20;
    public const int EvidenceSnapshotMaxBytes = 16 * 1024;
}

public sealed class KeyLoopException(string code, string message, int status = 400) : Exception(message)
{
    public string Code { get; } = code;
    public int Status { get; } = status;
}

public sealed class KeyVerificationDto
{
    public string State { get; set; } = "unknown";
    public string Text { get; set; } = "尚未验证";
    public string? FailureKind { get; set; }
    public int? HttpStatus { get; set; }
    public string? At { get; set; }
    public long? ElapsedMs { get; set; }
    public int ConsecutiveFailures { get; set; }
    public string? Trigger { get; set; }
}

public sealed class KeyHistoryEntryDto
{
    public string Action { get; set; } = "rotate";
    public string? Fingerprint { get; set; }
    public string? PreviousFingerprint { get; set; }
    public string At { get; set; } = string.Empty;
    public string? Actor { get; set; }
    public string? RotationTestId { get; set; }
    public string? TestSummary { get; set; }
}

public sealed class VerificationScheduleDto
{
    public bool Enabled { get; set; } = true;
    public int IntervalMinutes { get; set; } = KeyLoopConstants.DefaultVerifyIntervalMinutes;
    public int NotifyAfterFailures { get; set; } = KeyLoopConstants.DefaultNotifyAfterFailures;
    public string Notify { get; set; } = KeyLoopConstants.DefaultNotifyTarget;
}

public sealed class ProviderKeyOverviewDto
{
    public string PlatformId { get; set; } = string.Empty;
    public string KeyStatus { get; set; } = "missing";
    public string? KeyFingerprint { get; set; }
    public string? KeyRecordedAt { get; set; }
    public string? KeyRecordedBy { get; set; }
    public KeyVerificationDto Verification { get; set; } = new();
    public int ModelCount { get; set; }
    public int EnabledModelCount { get; set; }
    public int InheritModelCount { get; set; }
    public int OwnKeyModelCount { get; set; }
    public long Calls24h { get; set; }
    public long Failed24h { get; set; }
    public double? SuccessRate24h { get; set; }
    public string? LastCallAt { get; set; }
    public string? LastCallStatus24h { get; set; }
    public int? LastCallHttpStatus24h { get; set; }
    public List<KeyHistoryEntryDto> KeyHistory { get; set; } = new();
    public VerificationScheduleDto VerificationSchedule { get; set; } = new();
}

public sealed class ProviderKeyOverviewDataDto
{
    public List<ProviderKeyOverviewDto> Items { get; set; } = new();
    public bool RevealFingerprint { get; set; }
    public string GeneratedAt { get; set; } = string.Empty;
}

public sealed class VerifyProvidersRequestDto
{
    public List<string>? PlatformIds { get; set; }
}

public sealed class ModelDailyCallDto
{
    public string Date { get; set; } = string.Empty;
    public long Calls { get; set; }
    public long Failed { get; set; }
}

public sealed class ModelTopCallerDto
{
    public string Name { get; set; } = string.Empty;
    public long Calls { get; set; }
    public double Pct { get; set; }
}

public sealed class PublicModelRefDto
{
    public string Id { get; set; } = string.Empty;
    public string PublicId { get; set; } = string.Empty;
    public bool Enabled { get; set; }
}

public sealed class ModelProbeBriefDto
{
    public bool Enabled { get; set; }
    public int IntervalMinutes { get; set; } = KeyLoopConstants.DefaultVerifyIntervalMinutes;
}

public sealed class ModelKeyUsageDto
{
    public string ModelId { get; set; } = string.Empty;
    public string KeyMode { get; set; } = "inherit";
    public string? KeyFingerprint { get; set; }
    public string KeyStatus { get; set; } = "missing";
    public long Calls7d { get; set; }
    public long Failed7d { get; set; }
    public double? SuccessRate7d { get; set; }
    public long? P95Ms7d { get; set; }
    public List<ModelDailyCallDto> Daily { get; set; } = new();
    public string? LastCallAt { get; set; }
    public List<ModelTopCallerDto> TopCallers { get; set; } = new();
    public List<PublicModelRefDto> PublicModels { get; set; } = new();
    public string? Alert { get; set; }
    public ModelProbeBriefDto Probe { get; set; } = new();
}

public sealed class ModelKeyUsageDataDto
{
    public List<ModelKeyUsageDto> Items { get; set; } = new();
    public bool RevealFingerprint { get; set; }
    public string GeneratedAt { get; set; } = string.Empty;
}

public sealed class ExchangeKeyOverviewDto
{
    public string ExchangeId { get; set; } = string.Empty;
    public string KeyStatus { get; set; } = "missing";
    public string? KeyFingerprint { get; set; }
    public string? KeyRecordedAt { get; set; }
    public string? KeyRecordedBy { get; set; }
    public KeyVerificationDto Verification { get; set; } = new();
    public List<KeyHistoryEntryDto> KeyHistory { get; set; } = new();
}

public sealed class ExchangeKeyOverviewDataDto
{
    public List<ExchangeKeyOverviewDto> Items { get; set; } = new();
    public bool RevealFingerprint { get; set; }
    public string GeneratedAt { get; set; } = string.Empty;
}

public sealed class ModelChangeEntryDto
{
    public string Action { get; set; } = string.Empty;
    public string Summary { get; set; } = string.Empty;
    public string? Actor { get; set; }
    public string At { get; set; } = string.Empty;
    public bool Success { get; set; }
}

public sealed class ModelChangesDataDto
{
    public List<ModelChangeEntryDto> Items { get; set; } = new();
}

public sealed class KeyCheckRequestDto
{
    public string? ApiKey { get; set; }
    public bool? UseStoredKey { get; set; }
}

public sealed class KeyCheckStepDto
{
    public string Id { get; set; } = string.Empty;
    public string Label { get; set; } = string.Empty;
    public string State { get; set; } = "skip";
    public string Result { get; set; } = "已跳过";
    public long? ElapsedMs { get; set; }
    public int? HttpStatus { get; set; }
    public string? Reason { get; set; }
    public string? Next { get; set; }
}

public sealed class ScopeEstimateDto
{
    public int Count { get; set; }
    public double? CoveragePct { get; set; }
    public int EstSeconds { get; set; }
    public decimal? EstCostUsd { get; set; }
    public List<string> ModelNames { get; set; } = new();
}

public sealed class RotationPlanDto
{
    public ScopeEstimateDto Top { get; set; } = new();
    public ScopeEstimateDto All { get; set; } = new();
}

public sealed class KeyCheckResultDto
{
    public string CheckId { get; set; } = string.Empty;
    public bool Passed { get; set; }
    public long ElapsedMs { get; set; }
    public string CandidateFingerprint { get; set; } = string.Empty;
    public List<KeyCheckStepDto> Steps { get; set; } = new();
    public RotationPlanDto? Plan { get; set; }
}

public sealed class RotationTestItemDto
{
    public string ModelId { get; set; } = string.Empty;
    public string ModelName { get; set; } = string.Empty;
    public string? DisplayName { get; set; }
    public string State { get; set; } = "pending";
    public int? HttpStatus { get; set; }
    public long? ElapsedMs { get; set; }
    public decimal? CostUsd { get; set; }
    public string? FailureKind { get; set; }
    public string? Reason { get; set; }
    public string? Next { get; set; }
    public string? RequestId { get; set; }
}

public sealed class RotationTestDto
{
    public string Id { get; set; } = string.Empty;
    public string TargetType { get; set; } = "platform";
    public string TargetId { get; set; } = string.Empty;
    public string TargetName { get; set; } = string.Empty;
    public string Scope { get; set; } = "top";
    public string Trigger { get; set; } = "rotation";
    public string Status { get; set; } = "queued";
    public int Total { get; set; }
    public int Done { get; set; }
    public int Passed { get; set; }
    public int Failed { get; set; }
    public long ElapsedMs { get; set; }
    public decimal? CostUsd { get; set; }
    public string Coverage { get; set; } = string.Empty;
    public string? OldFingerprint { get; set; }
    public string? NewFingerprint { get; set; }
    public string? Actor { get; set; }
    public string StartedAt { get; set; } = string.Empty;
    public string? FinishedAt { get; set; }
    public List<RotationTestItemDto> Items { get; set; } = new();
}

public sealed class RotationTestListDataDto
{
    public List<RotationTestDto> Items { get; set; } = new();
}

public sealed class StartRotationTestRequestDto
{
    public string? TargetType { get; set; }
    public string? TargetId { get; set; }
    public string? Scope { get; set; }
    public List<string>? ModelIds { get; set; }
}

public sealed class StartRotationTestResultDto
{
    public string RotationTestId { get; set; } = string.Empty;
}

public sealed class ModelTestRequestDto
{
    public string? Via { get; set; }
    public string? Preset { get; set; }
    public string? Message { get; set; }
}

public sealed class ModelTestResultDto
{
    public string Id { get; set; } = string.Empty;
    public string RequestId { get; set; } = string.Empty;
    public string State { get; set; } = "ok";
    public int? HttpStatus { get; set; }
    public long? FirstTokenMs { get; set; }
    public long TotalMs { get; set; }
    public int? InputTokens { get; set; }
    public int? OutputTokens { get; set; }
    public decimal? CostUsd { get; set; }
    public string Text { get; set; } = string.Empty;
    public string? KeyFingerprint { get; set; }
    public string Route { get; set; } = string.Empty;
    public string Via { get; set; } = "direct";
    public string Preset { get; set; } = "minimal";
    public string? FailureKind { get; set; }
    public string? Reason { get; set; }
    public string At { get; set; } = string.Empty;
}

public sealed class ModelTestHistoryItemDto
{
    public string Id { get; set; } = string.Empty;
    public string Trigger { get; set; } = "manual";
    public string State { get; set; } = "ok";
    public int? HttpStatus { get; set; }
    public long? TotalMs { get; set; }
    public string At { get; set; } = string.Empty;
    public string? RequestId { get; set; }
    public string? Via { get; set; }
    public string? Detail { get; set; }
}

public sealed class ProbeSettingsDto
{
    public bool Enabled { get; set; }
    public int IntervalMinutes { get; set; } = KeyLoopConstants.DefaultVerifyIntervalMinutes;
    public int NotifyAfterFailures { get; set; } = KeyLoopConstants.DefaultNotifyAfterFailures;
    public string Notify { get; set; } = KeyLoopConstants.DefaultNotifyTarget;
    public decimal? EstMonthlyCostUsd { get; set; }
    public string? LastRunAt { get; set; }
    public string? LastState { get; set; }
}

public sealed class ModelPresetEstimateDto
{
    public int Calls { get; set; } = 1;
    public decimal? CostUsd { get; set; }
}

public sealed class ModelTestsDataDto
{
    public List<ModelTestHistoryItemDto> Items { get; set; } = new();
    public ProbeSettingsDto Probe { get; set; } = new();
    public Dictionary<string, ModelPresetEstimateDto> Estimates { get; set; } = new(StringComparer.Ordinal);
    public int RetentionDays { get; set; } = KeyLoopConstants.RetentionDays;
}

public sealed class UpdateModelProbeRequestDto
{
    public bool? Enabled { get; set; }
}

public sealed class UpstreamEvidenceItemDto
{
    public string Id { get; set; } = string.Empty;
    public string CorrelationId { get; set; } = string.Empty;
    public string RequestId { get; set; } = string.Empty;
    public string TargetType { get; set; } = string.Empty;
    public string TargetId { get; set; } = string.Empty;
    public string Service { get; set; } = string.Empty;
    public string Operation { get; set; } = string.Empty;
    public int Attempt { get; set; }
    public string Method { get; set; } = string.Empty;
    public string RedactedUrl { get; set; } = string.Empty;
    public string? KeyFingerprint { get; set; }
    public string StartedAt { get; set; } = string.Empty;
    public string EndedAt { get; set; } = string.Empty;
    public long ElapsedMs { get; set; }
    public bool ReceivedResponse { get; set; }
    public string? FailureStage { get; set; }
    public int? HttpStatus { get; set; }
    public string? ContentType { get; set; }
    public string? UpstreamRequestId { get; set; }
    public string? UpstreamErrorCode { get; set; }
    public string? UpstreamErrorType { get; set; }
    public string? RedactedUpstreamReason { get; set; }
    public Dictionary<string, string> SafeHeaders { get; set; } = new();
    public string? BodySnapshot { get; set; }
    public int OriginalBytes { get; set; }
    public bool Truncated { get; set; }
    public string? TruncateReason { get; set; }
    public bool ParseSucceeded { get; set; }
    public Dictionary<string, string> FieldStates { get; set; } = new();
    public string? FailureKind { get; set; }
    public string LocalConclusion { get; set; } = string.Empty;
    public string? RecoveryNextStep { get; set; }
}

public sealed class UpstreamEvidenceListDataDto
{
    public List<UpstreamEvidenceItemDto> Items { get; set; } = new();
}
