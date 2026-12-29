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
        DateTimeOffset? CompletedAt = null, int Markers = 0);

    private readonly object _gate = new();
    private LiteraryModelRoute? _route;
    private Receipt? _receipt;
    private DateTimeOffset _eligibleAt;
    private Attempt? _active;

    internal LiteraryModelRoute? Candidate(Receipt? receipt)
    {
        lock (_gate)
            return receipt is { Phase: "waiting" or "failed" or "fallback" } && receipt == _receipt
                && _eligibleAt != DateTimeOffset.MinValue ? _route : null;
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
                if (_route != candidate || _receipt?.Phase is "delivered" or "confirmed")
                {
                    _route = candidate;
                    _active = null;
                    _receipt = new("waiting", now);
                }
                _eligibleAt = now;
            }
            else
            {
                _eligibleAt = DateTimeOffset.MinValue;
            }

            if (_route is null || _receipt is null) return null;
            if (_receipt.Phase is "delivered" or "confirmed")
            {
                // 同一公开 ID 换成员、删池、变为降级状态均不能替代原线路恢复。
                var same = snapshot.FailureCount == 0 && health is { Unavailable: 0, DefaultAvailable: true }
                    && health.Total == health.Available && snapshot.LiteraryRoutes.Count(
                        r => r.PublicId == _route.PublicId && r.Platform == _route.Platform
                            && r.Model == _route.Model && r.Health == "Healthy" && !r.Eligible) == 1;
                _receipt = _receipt with { Phase = same ? "confirmed" : "delivered" };
            }
            return _receipt;
        }
    }

    internal Attempt? Begin(string publicId)
    {
        lock (_gate)
        {
            var now = clock.GetUtcNow();
            if (_route is null || _receipt is null || _active != null || _route.PublicId != publicId
                || now < _eligibleAt || now - _eligibleAt > TimeSpan.FromSeconds(60)) return null;
            _receipt = new("running", _eligibleAt, now);
            _eligibleAt = DateTimeOffset.MinValue;
            return _active = new Attempt(this, _route);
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

    internal sealed class Attempt(LiteraryRecovery owner, LiteraryModelRoute route) : IDisposable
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
                    _matched = r == StreamRouteReceipt.Create(route.PublicId, route.Platform, route.Model, true, false);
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
