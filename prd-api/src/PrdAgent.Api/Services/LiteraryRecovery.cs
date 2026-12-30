using PrdAgent.Core.Interfaces;
using PrdAgent.Infrastructure.Services;

namespace PrdAgent.Api.Services;

/// <summary>
/// 一个预览进程只追踪一条有把握归因的故障。网关负责独占半开、执行请求和恢复线路。
/// 这里不持有网关或数据库，不发起请求、替换模型或改健康位。重启后重新取证。
/// </summary>
internal sealed class LiteraryRecovery(TimeProvider clock)
{
    internal sealed record Receipt(string Phase, DateTimeOffset ObservedAt, DateTimeOffset? StartedAt = null,
        DateTimeOffset? CompletedAt = null, int Markers = 0, string? ModelCode = null);

    // 只取文学选择器中已发布的逻辑编码。物理模型、平台和上游日志均不得作为显示名称的后备。
    internal static string? DisplayCode(string id)
    {
        var parts = id.Split('/');
        return parts.Length is 1 or 2 && parts.All(p => p.Length is > 0 and <= 64
            && char.IsAsciiLetterOrDigit(p[0])
            && p.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '_' or '-')) ? id : null;
    }

    private readonly object _gate = new();
    private LiteraryModelRoute? _route;
    private Receipt? _receipt;
    private DateTimeOffset _eligibleAt;
    private bool _requireHalfOpen;
    private bool _isDefault;
    private Attempt? _active;

    internal LiteraryModelRoute? Candidate(Receipt? receipt)
    {
        lock (_gate)
            return receipt is { Phase: "waiting" or "failed" or "fallback" } && receipt == _receipt
                && _requireHalfOpen && _eligibleAt != DateTimeOffset.MinValue ? _route : null;
    }

    internal Receipt? Observe(ModelCatalogContractProbeResult snapshot)
    {
        lock (_gate)
        {
            var now = clock.GetUtcNow();
            var health = snapshot.LiteraryChat;
            if (_active != null && now - _receipt!.StartedAt > TimeSpan.FromMinutes(3))
                Finish(_active, "failed", 0);
            if (health is { Unavailable: 1, ProbeEligible: 1 } && health.Total == health.Available + 1
                && snapshot.FailureCount == 1
                && snapshot.LiteraryRoutes.Where(r => r is { Eligible: true, Health: "Unavailable" }).ToArray() is [var candidate])
            {
                if (_route is null || _route.PublicId != candidate.PublicId || _route.Platform != candidate.Platform
                    || _route.Model != candidate.Model || _receipt?.Phase is "delivered" or "confirmed")
                {
                    _active = null;
                    _receipt = new("waiting", now, ModelCode: DisplayCode(candidate.PublicId));
                }
                _route = candidate;
                _isDefault = candidate.IsDefault;
                _requireHalfOpen = true;
                _eligibleAt = now;
            }
            else
            {
                _eligibleAt = DateTimeOffset.MinValue;
                _requireHalfOpen = false;
                _isDefault = false;
            }

            if (_route is null || _receipt is null) return null;
            // 同一公开 ID 换成员、删池、变为降级状态均不能替代原线路恢复。
            var same = snapshot.FailureCount == 0 && health is { Unavailable: 0, DefaultAvailable: true }
                && health.Total == health.Available && snapshot.LiteraryRoutes.Count(
                    r => r.PublicId == _route.PublicId && r.Platform == _route.Platform
                        && r.Model == _route.Model && r.Health == "Healthy" && !r.Eligible) == 1;
            if (_receipt.Phase is "delivered" or "confirmed")
                _receipt = _receipt with { Phase = same ? "confirmed" : "delivered" };
            else if (same && _active is null)
            {
                // 同线路可能先被其他业务恢复。仍需一次新的文学创作交付，不能永远等待下一次熔断。
                _isDefault = snapshot.LiteraryRoutes.Any(r => r.IsDefault && r.PublicId == _route.PublicId
                    && r.Platform == _route.Platform && r.Model == _route.Model && r.Health == "Healthy" && !r.Eligible);
                _eligibleAt = now;
            }
            return _receipt;
        }
    }

    internal Attempt? Begin(string publicId)
    {
        lock (_gate)
        {
            var now = clock.GetUtcNow();
            // 默认请求不带 modelId。仅当两份目录均指向原线路时采集，最终仍由网关首帧验明实际命中。
            if (_route is null || _receipt is null || _active != null
                || (string.IsNullOrWhiteSpace(publicId) ? !_isDefault : _route.PublicId != publicId)
                || now < _eligibleAt || now - _eligibleAt > TimeSpan.FromSeconds(60)) return null;
            _receipt = new("running", _eligibleAt, now, ModelCode: _receipt.ModelCode);
            _eligibleAt = DateTimeOffset.MinValue;
            return _active = new Attempt(this, _route, _requireHalfOpen);
        }
    }

    private void Finish(Attempt attempt, string phase, int markers)
    {
        lock (_gate)
        {
            if (_active != attempt || _receipt is null) return;
            _active = null;
            _eligibleAt = DateTimeOffset.MinValue;
            _receipt = _receipt with { Phase = phase, CompletedAt = clock.GetUtcNow(), Markers = markers };
        }
    }

    internal sealed class Attempt(LiteraryRecovery owner, LiteraryModelRoute route, bool requireHalfOpen) : IDisposable
    {
        private bool _matched, _hasOutput, _done, _invalid, _started, _fallback;
        internal void Read(LLMStreamChunk chunk)
        {
            if (_done) _invalid = true;
            switch (chunk.Type)
            {
                case "start":
                    _invalid |= _started;
                    _started = true;
                    var r = chunk.RouteReceipt;
                    _fallback = r?.Fallback == true;
                    _matched = r == StreamRouteReceipt.Create(route.PublicId, route.Platform, route.Model, requireHalfOpen, false);
                    break;
                case "delta":
                    if (_matched && !string.IsNullOrWhiteSpace(chunk.Content)) _hasOutput = true;
                    break;
                case "done": _done = true; break;
                case "error": _invalid = true; break;
            }
        }

        internal void Saved(int markers, int fallbacks)
        {
            var proven = _matched && _hasOutput && _done && !_invalid && fallbacks == 0 && markers > 0;
            owner.Finish(this, proven ? "delivered" : _fallback || fallbacks > 0 ? "fallback" : "failed",
                proven ? markers : 0);
        }

        public void Dispose() => owner.Finish(this, "failed", 0);
    }
}
