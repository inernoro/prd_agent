namespace PrdAgent.LlmGw.KeyLoop;

/// <summary>
/// B3 密钥替换后测试任务后台执行器。
/// 支持保存后即时唤醒、多实例原子租约领取与进程重启后遗留任务恢复。
/// </summary>
public sealed class KeyRotationTestWorker(
    KeyLoopService service,
    ILogger<KeyRotationTestWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            await Task.Delay(TimeSpan.FromSeconds(2), stoppingToken);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            return;
        }

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                while (service.WakeupReader.TryRead(out _))
                {
                }

                await service.ProcessPendingRotationTestsAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                logger.LogError(ex, "KeyRotationTestWorker 执行测试批次异常");
            }

            try
            {
                using var delayCts = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
                var waitWakeupTask = service.WakeupReader.WaitToReadAsync(delayCts.Token).AsTask();
                var pollDelayTask = Task.Delay(TimeSpan.FromSeconds(4), delayCts.Token);
                await Task.WhenAny(waitWakeupTask, pollDelayTask);
                await delayCts.CancelAsync();
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (OperationCanceledException)
            {
                // 正常取消未命中的另一路等待任务
            }
        }
    }
}

/// <summary>
/// B6 后台定时验证器：
/// 每分钟巡检一次到期目标，对已配置密钥的供应方与转接上游每 30 分钟做一次零推理费用连接+鉴权验证，
/// 并对开启定时探测（ProbeEnabled == true）的型号每 30 分钟发一次最小请求。
/// </summary>
public sealed class KeyVerificationScheduleWorker(
    KeyLoopService service,
    ILogger<KeyVerificationScheduleWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            await Task.Delay(TimeSpan.FromSeconds(20), stoppingToken);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            return;
        }

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await service.RunScheduledVerificationTickAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                logger.LogError(ex, "KeyVerificationScheduleWorker 定时巡检异常");
            }

            try
            {
                await Task.Delay(TimeSpan.FromMinutes(1), stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
        }
    }
}
