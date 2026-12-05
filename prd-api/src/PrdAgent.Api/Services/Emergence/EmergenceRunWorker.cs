using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>有新任务时叫醒执行器，不用等下一次巡查</summary>
public sealed class EmergenceRunSignal
{
    private readonly SemaphoreSlim _signal = new(0);
    public void Notify() => _signal.Release();
    public Task WaitAsync(TimeSpan timeout, CancellationToken ct) => _signal.WaitAsync(timeout, ct);
}

/// <summary>领取涌现任务。一次最多同时跑几个，多的排队</summary>
public sealed class EmergenceRunWorker(
    IServiceScopeFactory scopes, EmergenceRunSignal signal, ILogger<EmergenceRunWorker> logger,
    ITaskExecutionCoordinator? taskExecutions = null) : BackgroundService
{
    private const int MaxParallel = 6;
    /// <summary>没人叫醒时隔多久看一眼，兜住别的实例留下的任务</summary>
    private static readonly TimeSpan Patrol = TimeSpan.FromSeconds(15);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // 跑着的任务要在停机后归还名额，不随循环一起释放
        var slots = new SemaphoreSlim(MaxParallel);
        var running = new HashSet<Task>();
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await slots.WaitAsync(stoppingToken);
                EmergenceRun? run = null;
                try
                {
                    using var scope = scopes.CreateScope();
                    run = await EmergenceRunStore.ClaimAsync(scope.ServiceProvider.GetRequiredService<MongoDbContext>(), stoppingToken);
                }
                finally { if (run == null) slots.Release(); }
                if (run == null) { await signal.WaitAsync(Patrol, stoppingToken); continue; }

                running.RemoveWhere(x => x.IsCompleted);
                running.Add(Task.Run(async () =>
                {
                    try { await ProcessAsync(run, stoppingToken); }
                    finally { slots.Release(); }
                }, CancellationToken.None));
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                logger.LogError(ex, "[emergence] worker loop failed");
                try { await Task.Delay(TimeSpan.FromSeconds(3), stoppingToken); } catch (OperationCanceledException) { break; }
            }
        }
        // 停机时等正在跑的把「停下了」写完，再放行
        await Task.WhenAll(running);
    }

    private async Task ProcessAsync(EmergenceRun run, CancellationToken stoppingToken)
    {
        using var scope = scopes.CreateScope();
        try
        {
            await using var attempt = await TaskExecutionAttempt.AcquireAsync(taskExecutions, run.TaskPermitId, run.Id);
            if (attempt.ShouldSkip) throw new InvalidOperationException("task permit is held elsewhere");
            using var identity = TaskExecutionContext.Enter(attempt.Lease?.Identity ?? TaskExecutionContext.ForRun(run.TaskPermitId, run.Id));
            await scope.ServiceProvider.GetRequiredService<EmergenceRunner>().ExecuteAsync(run, stoppingToken);
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "[emergence] run could not start run={RunId}", run.Id);
            try
            {
                await EmergenceRunStore.FinishAsync(scope.ServiceProvider.GetRequiredService<MongoDbContext>(), run, RunStatuses.Error,
                    "这次没有启动成功，可以再点一次。");
            }
            catch (Exception inner) { logger.LogError(inner, "[emergence] run could not be closed run={RunId}", run.Id); }
        }
    }
}
