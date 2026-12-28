namespace PrdAgent.Api.Services.Speech;

/// <summary>服务端任务独立于MCP连接，四个消费循环通过Mongo原子认领。</summary>
public sealed class SpeechRunWorker(IServiceScopeFactory scopes, ILogger<SpeechRunWorker> logger) : BackgroundService
{
    private readonly SpeechWorkerSlots slots = new();

    protected override Task ExecuteAsync(CancellationToken stoppingToken)
        => Task.WhenAll(Enumerable.Range(0, 4).Select(_ => ConsumeAsync(Guid.NewGuid().ToString("N"), stoppingToken)));

    private async Task ConsumeAsync(string id, CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                using var scope = scopes.CreateScope();
                var service = scope.ServiceProvider.GetRequiredService<SpeechGenerationService>();
                if (!await service.ProcessNextAsync(id, slots)) await Task.Delay(1000, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                logger.LogError(ex, "Speech worker cycle failed");
                try { await Task.Delay(3000, stoppingToken); } catch (OperationCanceledException) { break; }
            }
        }
    }
}

/// <summary>同一使用者最多占用本实例一半的执行位置，跨实例的配置上限仍由 Mongo 统一执行。</summary>
internal sealed class SpeechWorkerSlots
{
    private readonly Dictionary<string, int> active = new(StringComparer.Ordinal);
    private const int PerOwner = 2;

    public string[] FullOwners()
    {
        lock (active) return active.Where(x => x.Value >= PerOwner).Select(x => x.Key).ToArray();
    }

    public bool TryTake(string owner)
    {
        lock (active)
        {
            var count = active.GetValueOrDefault(owner);
            if (count >= PerOwner) return false;
            active[owner] = count + 1;
            return true;
        }
    }

    public void Release(string owner)
    {
        lock (active)
        {
            if (--active[owner] == 0) active.Remove(owner);
        }
    }
}
