namespace PrdAgent.Api.Services.Streaming;

/// <summary>
/// 只给可续订的只读事件流和未接单的影片处理器使用。发布器在旧容器自己的 tmpfs 上更新时间戳，
/// 旧订阅在心跳间隙正常收尾。回切后新建的订阅从当前时间戳开始，不受旧通知影响。
/// </summary>
internal sealed class ReleaseSubscription
{
    internal const string Marker = "/tmp/map-renew-subscriptions";
    private readonly string _marker;
    private readonly DateTime _initial;

    internal ReleaseSubscription(string marker = Marker)
    {
        _marker = marker;
        _initial = File.GetLastWriteTimeUtc(marker);
    }

    internal bool ShouldReconnect => File.GetLastWriteTimeUtc(_marker) != _initial;
}
