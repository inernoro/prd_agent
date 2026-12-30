using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Extensions.Caching.Memory;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Controllers.Api.MarketplaceSkills;

/// <summary>
/// 阅读、预览、下载共用一份已发布的原始 ZIP。调用方每次先按当前权限查库，绝不按技能名命中旧版本。
/// 发布时写入，跨站存量在第一次使用时填充。缓存丢失时仍以发布记录指向的对象为准。
/// </summary>
public sealed class MarketplaceArchiveReader(
    IAssetStorage storage, IHttpClientFactory clients, ICacheManager cache,
    ILogger<MarketplaceArchiveReader> logger, IHostApplicationLifetime lifetime,
    IMongoCollection<ApiRequestLog> audits, IHttpContextAccessor contexts) : IDisposable
{
    private const int SharedLimit = 512 * 1024;
    private static readonly TimeSpan CacheBudget = TimeSpan.FromMilliseconds(400);
    private readonly MemoryCache _local = new(new MemoryCacheOptions { SizeLimit = 32 * 1024 * 1024 });
    private readonly ConcurrentDictionary<string, Lazy<Task<byte[]>>> _pending = new();
    private long _lastFailure;

    // 只暴露异常信号。连续三个两小时巡检周期都能发现一次故障，过期自动清除。
    internal bool RecentlyDegraded => Interlocked.Read(ref _lastFailure) > DateTime.UtcNow.AddHours(-6).Ticks;

    private static string ReleaseKey(MarketplaceSkill skill)
    {
        MarketplaceSkillArchive.Validate(skill);
        var identity = JsonSerializer.SerializeToUtf8Bytes(new
        {
            skill.Id, skill.ZipKey, skill.ZipUrl, skill.ZipSizeBytes, skill.Version,
            Published = skill.ContentUpdatedAt?.ToUniversalTime().Ticks / TimeSpan.TicksPerMillisecond
        });
        return "market-skill:zip:v1:" + Convert.ToHexString(SHA256.HashData(identity));
    }

    public async Task<byte[]> ReadAsync(MarketplaceSkill skill, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var key = ReleaseKey(skill);
        if (_local.TryGetValue(key, out byte[]? bytes) && bytes != null)
        {
            logger.LogInformation("技能包读取 skill={SkillId} source=memory bytes={Bytes}", skill.Id, bytes.Length);
            return bytes;
        }

        // 每次只有一个源请求。关闭一个问答只取消本次等待，不取消另一个读者正在共用的下载。
        var requestId = contexts.HttpContext?.Items["RequestId"] as string
            ?? Activity.Current?.Id ?? contexts.HttpContext?.TraceIdentifier ?? Guid.NewGuid().ToString("N");
        var shared = _pending.GetOrAdd(key, _ => new Lazy<Task<byte[]>>(() => LoadAsync(key, skill, requestId)));
        return await shared.Value.WaitAsync(ct);
    }

    private async Task<byte[]> LoadAsync(string key, MarketplaceSkill skill, string requestId)
    {
        var clock = Stopwatch.StartNew();
        try
        {
            if (_local.TryGetValue(key, out byte[]? local) && local != null) return local;
            if (skill.ZipSizeBytes <= SharedLimit)
            {
                try
                {
                    var hit = await cache.GetAsync<byte[]>(key).WaitAsync(CacheBudget);
                    if (hit != null)
                    {
                        MarketplaceSkillArchive.CheckArchive(skill, hit);
                        logger.LogInformation("技能包读取 skill={SkillId} source=redis bytes={Bytes} elapsedMs={Elapsed}",
                            skill.Id, hit.Length, clock.ElapsedMilliseconds);
                        return Remember(key, hit);
                    }
                }
                catch (Exception ex) { Report(skill, "cache-read", ex); }
            }

            var bytes = await MarketplaceSkillArchive.ReadAsync(skill, storage, clients, lifetime.ApplicationStopping,
                requestId, log => PersistAsync(skill, log), logger);
            await StoreAsync(key, skill, bytes);
            logger.LogInformation("技能包读取 skill={SkillId} source=origin bytes={Bytes} elapsedMs={Elapsed}",
                skill.Id, bytes.Length, clock.ElapsedMilliseconds);
            return bytes;
        }
        catch (Exception ex) when (!lifetime.ApplicationStopping.IsCancellationRequested)
        {
            Report(skill, "origin", ex);
            throw;
        }
        finally { _pending.TryRemove(key, out _); }
    }

    // 独立短预算，不能让读者断开、对象超时或日志库异常抹掉诊断信号，也不能重发下载。
    private async Task PersistAsync(MarketplaceSkill skill, ApiRequestLog log)
    {
        try
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(1));
            await audits.InsertOneAsync(log, cancellationToken: deadline.Token).WaitAsync(deadline.Token);
        }
        catch (Exception ex)
        {
            Report(skill, "audit", ex);
            logger.LogError("技能包响应审计缺失 request={RequestId} audit={AuditId} result={Result}",
                log.RequestId, log.Id, log.Status);
        }
    }

    public async Task PrimeAsync(MarketplaceSkill skill, byte[] bytes)
    {
        if (!skill.IsPublic) return;
        try
        {
            var key = ReleaseKey(skill);
            MarketplaceSkillArchive.CheckArchive(skill, bytes);
            await StoreAsync(key, skill, bytes);
        }
        catch (Exception ex) { Report(skill, "publish", ex); }
    }

    private byte[] Remember(string key, byte[] bytes) =>
        _local.Set(key, bytes, new MemoryCacheEntryOptions { Size = bytes.Length, AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(30) });

    private async Task StoreAsync(string key, MarketplaceSkill skill, byte[] bytes)
    {
        Remember(key, bytes);
        if (bytes.Length > SharedLimit) return;
        try { await cache.SetAsync(key, bytes, TimeSpan.FromDays(7)).WaitAsync(CacheBudget); }
        catch (Exception ex) { Report(skill, "cache-write", ex); }
    }

    private void Report(MarketplaceSkill skill, string stage, Exception ex)
    {
        Interlocked.Exchange(ref _lastFailure, DateTime.UtcNow.Ticks);
        logger.LogWarning("技能包异常 skill={SkillId} stage={Stage} reason={Reason}", skill.Id, stage, ex.GetType().Name);
    }

    public void Dispose() => _local.Dispose();
}
