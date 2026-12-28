using System.Linq.Expressions;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

/// <summary>只接管原任务已经提交的影片。读取对象期间暂停、续租或替换结果都会使最终写入失效。</summary>
internal static class QuickCreationFilmRecovery
{
    // 暂停会立即撤销执行许可。调度方确认停止前只可保存这一份原任务的进度，
    // 读取快照期间如果更换了租约、执行槽或暂停请求，不得写入。
    internal static Expression<Func<DesignArtifactRun, bool>> PauseMatch(DesignArtifactRun run, DateTime now) =>
        row => row.Id == run.Id && row.DeploymentSlug == DeploymentScope.Current
            && row.UserId == run.UserId && row.UserId != null && row.UserId != ""
            && row.Status == RunStatuses.Running && row.ArtifactType == DesignArtifactTypes.CodeFilm
            && row.Runtime == DesignArtifactRuntimes.OpenDesign && row.Operation == DesignArtifactOperations.Generate
            && row.QuickCreation != null && row.QuickCreation.BrowserFilm
            && row.LeaseOwnerId != null && row.LeaseOwnerId == run.LeaseOwnerId && row.LeaseExpiresAt > now
            && row.CodeFilmRuntimeSlot == run.CodeFilmRuntimeSlot && row.CancelRequestedAt != null
            && row.CancelRequestedAt == run.CancelRequestedAt && row.CancelRequestedByUserId == run.UserId
            && row.ProducedArtifactSiteId == null && row.ProducedArtifactRevisionId == null
            && row.RetiredRevisionAdoptedAt == null && !row.CleanupPending && row.CleanupStartedAt == null;

    internal static Expression<Func<DesignArtifactRun, bool>>? Match(DesignArtifactRun run, DateTime now)
    {
        if (run.DeploymentSlug != DeploymentScope.Current || run.Status != RunStatuses.Running
            || run.ArtifactType != DesignArtifactTypes.CodeFilm || run.Runtime != DesignArtifactRuntimes.OpenDesign
            || run.Operation != DesignArtifactOperations.Generate || run.QuickCreation?.BrowserFilm != true
            || run.CancelRequestedAt != null || run.RetiredRevisionAdoptedAt != null
            || run.CleanupPending || run.CleanupStartedAt != null || run.CleanupLeaseOwnerId != null
            || run.QuickCreationPublishedSiteId != null || run.WorkspacePendingResultAssetKey != null
            || string.IsNullOrWhiteSpace(run.UserId) || string.IsNullOrWhiteSpace(run.LeaseOwnerId)
            || run.LeaseExpiresAt == null || run.LeaseExpiresAt > now
            || string.IsNullOrWhiteSpace(run.WorkspaceResultAssetKey) || string.IsNullOrWhiteSpace(run.WorkspaceResultSha256))
            return null;

        return row => row.DeploymentSlug == DeploymentScope.Current && row.Id == run.Id && row.UserId == run.UserId
            && row.Status == RunStatuses.Running && row.ArtifactType == DesignArtifactTypes.CodeFilm
            && row.Runtime == DesignArtifactRuntimes.OpenDesign && row.Operation == DesignArtifactOperations.Generate
            && row.QuickCreation != null && row.QuickCreation.BrowserFilm && row.QuickCreation.Trial == run.QuickCreation.Trial
            && row.CancelRequestedAt == null && row.RetiredRevisionAdoptedAt == null
            && !row.CleanupPending && row.CleanupStartedAt == null && row.CleanupLeaseOwnerId == null
            && row.QuickCreationPublishedSiteId == null && row.WorkspacePendingResultAssetKey == null
            && row.LeaseOwnerId == run.LeaseOwnerId && row.LeaseExpiresAt == run.LeaseExpiresAt
            && row.WorkspaceResultAssetKey == run.WorkspaceResultAssetKey && row.WorkspaceResultSha256 == run.WorkspaceResultSha256;
    }

    internal static string? NarrationWarning(DesignArtifactRun run) =>
        run.QuickCreation?.Narration != null && run.QuickCreationNarrationMix == null
            ? "影片已恢复，指定配音未完成，当前播放原配音。可用「换配音」重新选择。"
            : run.QuickCreationNarrationError;
}
