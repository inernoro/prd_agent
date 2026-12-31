using System.Collections.Concurrent;
using System.Threading.Channels;
using PrdAgent.Core.Interfaces;

namespace PrdAgent.Infrastructure.Services.ChatAgent;

/// <summary>
/// 进程内的一轮对话队列。作用只有一个：把模型这段等待从 HTTP 请求生命周期里挪出去，
/// 于是用户刷新或关掉页面，这一轮照样跑完（服务端权威）。
/// 需要跨实例时换成 Redis 队列即可，对外接口不变。
/// </summary>
public sealed class InMemoryChatAgentTurnQueue : IChatAgentTurnQueue
{
    private readonly Channel<ChatAgentTurnJob> _channel = Channel.CreateUnbounded<ChatAgentTurnJob>(
        new UnboundedChannelOptions { SingleReader = false, SingleWriter = false });

    private readonly ConcurrentDictionary<(string Session, string Turn), SidecarDispatchGate> _dispatches = new();

    public async ValueTask EnqueueAsync(ChatAgentTurnJob job, CancellationToken ct)
    {
        var key = (job.SessionId, job.TurnId);
        if (!_dispatches.TryAdd(key, new SidecarDispatchGate())) throw new InvalidOperationException("对话轮次已经入队");
        try
        {
            await _channel.Writer.WriteAsync(job, ct);
        }
        catch
        {
            ReleaseDispatch(job.SessionId, job.TurnId);
            throw;
        }
    }

    public SidecarDispatchGate? FindDispatch(string sessionId, string turnId) =>
        _dispatches.TryGetValue((sessionId, turnId), out var gate) ? gate : null;

    public void ReleaseDispatch(string sessionId, string turnId)
    {
        if (_dispatches.TryRemove((sessionId, turnId), out var gate))
            gate.FinishDispatch(accepted: false);
    }

    public IAsyncEnumerable<ChatAgentTurnJob> DequeueAsync(CancellationToken ct) =>
        _channel.Reader.ReadAllAsync(ct);
}
