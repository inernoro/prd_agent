using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

// 仅缓存经工作区校验、配音合成后的当前一个不可变播放包。不同版本的冷读也串行，限制瞬时内存。
// 调用方仍逐次校验作品归属与查看权限。DeploymentScope 纳入键，不复用跨环境或其他用户的结果。
public sealed class QuickCreationPlaybackBuffer
{
    private sealed record Version(string? Scope, string? Slug, string User, string Run, string Type,
        string? Base, string? Key, string? Hash, string? Mix, string? MixKey, string? Template);
    private sealed record Entry(Version Version, byte[] Content, long Created);
    private readonly SemaphoreSlim _gate = new(1, 1);
    private Entry? _last;

    internal async Task<byte[]> GetAsync(DesignArtifactRun run, Func<Task<byte[]>> load, CancellationToken ct)
    {
        var version = new Version(DeploymentScope.CurrentDurable, run.DeploymentSlug, run.UserId, run.Id,
            run.ArtifactType, run.WorkspaceBaseRevision, run.WorkspaceResultAssetKey, run.WorkspaceResultSha256,
            run.QuickCreationNarrationMix?.Revision, run.QuickCreationNarrationMix?.AssetKey, run.QuickCreation?.TemplateId);
        await _gate.WaitAsync(ct);
        try
        {
            if (_last is { } last && last.Version == version && Environment.TickCount64 - last.Created < 120_000)
                return last.Content;
            _last = null;
            var bytes = await load();
            if (!string.IsNullOrEmpty(version.Hash) && !string.IsNullOrEmpty(version.Key) && bytes.Length <= 64 * 1024 * 1024)
                _last = new Entry(version, bytes, Environment.TickCount64);
            return bytes;
        }
        finally { _gate.Release(); }
    }
}
