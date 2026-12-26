using Microsoft.Extensions.Logging;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;

namespace PrdAgent.Infrastructure.LlmGateway;

public partial class LlmGateway
{
    public Action<string, string, int>? BarkEventObserverForTest { get; set; }

    private GatewayBarkAlertService? ResolveBarkAlerts()
    {
        if (_barkAlerts is not null) return _barkAlerts;
        if (_modelResolver is ModelResolver mr && mr.GatewayDb is not null)
        {
            return new GatewayBarkAlertService(
                mr.GatewayDb,
                _httpClientFactory,
                mr.Configuration,
                Microsoft.Extensions.Logging.Abstractions.NullLogger<GatewayBarkAlertService>.Instance);
        }
        return null;
    }

    private string EffectiveTenantId(string? requestTenantId)
        => !string.IsNullOrWhiteSpace(requestTenantId) ? requestTenantId! : _internalTenantId;

    /// <summary>
    /// 当次请求首字节返回前：若命中的是计费/余额/额度不足（402 或 403/429 欠费），
    /// 立即将当前口袋标记为耗尽并计算财务下次自动充值时间，若组内有后备口袋（2号超限/3号兜底）则原地无感切换并重发；
    /// 若是 5xx 宕机或普通并发限流，返回 false，绝不在同上游的 2/3 号口袋浪费重试，交由外层循环切模型池内下一上游。
    /// </summary>
    private async Task<bool> TryFailoverPocketOnBillingFailureAsync(
        ModelResolutionResult resolution,
        int statusCode,
        string? responseBody,
        string? requestTenantId,
        string? correlationId,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(resolution.PocketGroupId) || !resolution.PocketSlot.HasValue)
            return false;

        var billing = GatewayBillingFailure.Classify(statusCode, responseBody);
        if (billing is null)
            return false;

        var exhaustedSlot = resolution.PocketSlot.Value;
        var nextRefillAt = await _modelResolver.MarkPocketExhaustedAsync(
            EffectiveTenantId(requestTenantId),
            resolution.PocketGroupId,
            exhaustedSlot,
            billing.Code,
            billing.Reason,
            ct,
            resolution.PocketKeyFingerprint,
            resolution.PocketKeyVersion);

        var nextPocket = resolution.BackupPockets is { Count: > 0 } ? resolution.BackupPockets[0] : null;
        var refillText = nextRefillAt.HasValue
            ? nextRefillAt.Value.AddHours(8).ToString("MM-dd HH:mm") + " (UTC+8)"
            : null;

        ResolveBarkAlerts()?.QueuePocketSwitchAlert(
            EffectiveTenantId(requestTenantId),
            resolution.ActualPlatformName ?? resolution.ActualPlatformId ?? "上游",
            resolution.PocketGroupName ?? "默认口袋组",
            exhaustedSlot,
            nextPocket?.Slot,
            refillText,
            correlationId);

        if (nextPocket is null)
            return false;

        resolution.BackupPockets!.RemoveAt(0);
        resolution.ApiKey = nextPocket.ApiKey;
        resolution.PocketSlot = nextPocket.Slot;
        resolution.PocketKeyFingerprint = nextPocket.KeyFingerprint;
        resolution.PocketKeyVersion = nextPocket.KeyVersion;
        resolution.PocketIsRefillTrial = nextPocket.IsRefillTrial;

        _logger.LogInformation(
            "[LlmGateway.Pocket] {Platform} 口袋组 {Group} 的 {FromSlot} 号口袋触发 {Code}，当次请求内无感切换至 {ToSlot} 号口袋",
            resolution.ActualPlatformName ?? resolution.ActualPlatformId,
            resolution.PocketGroupName ?? resolution.PocketGroupId,
            exhaustedSlot,
            billing.Code,
            nextPocket.Slot);
        return true;
    }

    internal static bool IsValidNonStreamingInferencePayload(
        string? responseBody,
        string? parsedMessageContent,
        bool hasParsedToolCalls)
    {
        if (string.IsNullOrWhiteSpace(responseBody))
            return false;

        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(responseBody);
            if (doc.RootElement.ValueKind != System.Text.Json.JsonValueKind.Object)
                return false;

            if (doc.RootElement.TryGetProperty("error", out var errProp)
                && errProp.ValueKind is not (System.Text.Json.JsonValueKind.Null or System.Text.Json.JsonValueKind.Undefined))
            {
                return false;
            }
        }
        catch (System.Text.Json.JsonException)
        {
            return false;
        }

        return parsedMessageContent is not null || hasParsedToolCalls;
    }

    private async Task CommitPocketRefillTrialIfNeededAsync(
        ModelResolutionResult resolution,
        string? requestTenantId,
        CancellationToken ct)
    {
        if (!resolution.PocketIsRefillTrial
            || string.IsNullOrWhiteSpace(resolution.PocketGroupId)
            || !resolution.PocketSlot.HasValue)
            return;

        var testedFingerprint = resolution.PocketKeyFingerprint;
        var testedKeyVersion = resolution.PocketKeyVersion;
        var slot = resolution.PocketSlot.Value;
        var tenantId = EffectiveTenantId(requestTenantId);
        resolution.PocketIsRefillTrial = false;
        var recovered = await _modelResolver.MarkPocketRecoveredAsync(
            tenantId,
            resolution.PocketGroupId,
            slot,
            ct,
            expectedKeyFingerprint: testedFingerprint,
            expectedKeyVersion: testedKeyVersion);

        if (recovered)
        {
            var platformName = resolution.ActualPlatformName ?? resolution.ActualPlatformId ?? "上游";
            var groupName = resolution.PocketGroupName ?? "默认口袋组";
            BarkEventObserverForTest?.Invoke("refill_recovered", $"{platformName}:{groupName}:{slot}", 200);
            ResolveBarkAlerts()?.QueuePocketRefillRecoveredAlert(
                tenantId,
                platformName,
                groupName,
                slot);
        }
    }

    private async Task TryBindSubmittedAsyncTaskPocketAsync(
        ModelResolutionResult resolution,
        GatewayRawRequest request,
        string? responseBody)
    {
        if (string.IsNullOrWhiteSpace(resolution.PocketGroupId)
            || !resolution.PocketSlot.HasValue
            || !string.IsNullOrWhiteSpace(request.Context?.ProviderTaskId)
            || string.IsNullOrWhiteSpace(responseBody))
        {
            return;
        }

        string? submittedTaskId = null;
        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(responseBody);
            if (doc.RootElement.ValueKind == System.Text.Json.JsonValueKind.Object)
            {
                if (doc.RootElement.TryGetProperty("id", out var idEl) && idEl.ValueKind == System.Text.Json.JsonValueKind.String)
                    submittedTaskId = idEl.GetString();
                else if (doc.RootElement.TryGetProperty("generation_id", out var genEl) && genEl.ValueKind == System.Text.Json.JsonValueKind.String)
                    submittedTaskId = genEl.GetString();
                else if (doc.RootElement.TryGetProperty("task_id", out var taskEl) && taskEl.ValueKind == System.Text.Json.JsonValueKind.String)
                    submittedTaskId = taskEl.GetString();
            }
        }
        catch (System.Text.Json.JsonException)
        {
            return;
        }

        if (string.IsNullOrWhiteSpace(submittedTaskId))
            return;

        string? keyIdentityHash = null;
        if (!string.IsNullOrWhiteSpace(resolution.ApiKey))
        {
            var hashBytes = System.Security.Cryptography.SHA256.HashData(
                System.Text.Encoding.UTF8.GetBytes(resolution.ApiKey.Trim()));
            keyIdentityHash = Convert.ToHexString(hashBytes).ToLowerInvariant();
        }

        await _modelResolver.BindAsyncTaskPocketAsync(
            EffectiveTenantId(request.Context?.TenantId),
            submittedTaskId!.Trim(),
            resolution.OfferingId!,
            resolution.PocketGroupId!,
            resolution.PocketSlot.Value,
            resolution.PocketKeyFingerprint,
            CancellationToken.None,
            keyIdentityHash);
    }

    private void NotifyUpstreamFailoverViaBark(
        string? requestTenantId,
        ModelResolutionResult current,
        ModelResolutionResult next,
        int statusCode,
        string? correlationId)
    {
        var fromName = current.ActualPlatformName ?? current.ActualPlatformId ?? current.ActualModel ?? "当前上游";
        var toName = next.ActualPlatformName ?? next.ActualPlatformId ?? next.ActualModel ?? "备用上游";
        BarkEventObserverForTest?.Invoke("upstream_failover", $"{fromName}->{toName}", statusCode);
        ResolveBarkAlerts()?.QueueUpstreamFailoverAlert(
            EffectiveTenantId(requestTenantId),
            current.LogicalModelPublicId ?? current.ModelGroupCode ?? current.ModelGroupName,
            fromName,
            toName,
            statusCode,
            correlationId);
    }

    public static bool ShouldEmitPoolAllUnavailableBarkAlert(
        ModelResolutionResult lastResolution,
        int statusCode,
        string? errorBodyOrReason,
        bool allCandidatesExhausted)
    {
        if (!allCandidatesExhausted)
            return false;
        if (string.IsNullOrWhiteSpace(lastResolution.LogicalModelPublicId)
            && string.IsNullOrWhiteSpace(lastResolution.ModelGroupId))
            return false;
        if (statusCode == 400 || IsContentPolicyDenial(statusCode, errorBodyOrReason))
            return false;
        return true;
    }

    private void NotifyPoolAllUnavailableViaBarkIfApplicable(
        string? requestTenantId,
        ModelResolutionResult lastResolution,
        string? appCallerCode,
        int statusCode,
        string? errorBodyOrReason,
        string? correlationId,
        bool allCandidatesExhausted)
    {
        if (!ShouldEmitPoolAllUnavailableBarkAlert(lastResolution, statusCode, errorBodyOrReason, allCandidatesExhausted))
            return;

        var targetPool = lastResolution.LogicalModelPublicId ?? lastResolution.ModelGroupName ?? lastResolution.ModelGroupId ?? "";
        BarkEventObserverForTest?.Invoke("all_unavailable", targetPool, statusCode);
        ResolveBarkAlerts()?.QueuePoolAllUnavailableAlert(
            EffectiveTenantId(requestTenantId),
            lastResolution.LogicalModelPublicId ?? lastResolution.ModelGroupName ?? lastResolution.ModelGroupId,
            appCallerCode,
            statusCode,
            errorBodyOrReason,
            correlationId);
    }
}
