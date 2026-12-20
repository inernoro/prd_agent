using System.Security.Cryptography;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Caching.Memory;
using PrdAgent.Core.Models;
using StackExchange.Redis;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>每个已入场会话独立计量。音频不写入配额存储，短期回执只在本实例内保存。</summary>
public sealed class LiveAudienceSpeech(ConnectionMultiplexer redis, IMemoryCache cache, IConfiguration settings)
{
    // 等待时间有上限。复录另设并行上限，给第一次听写保留服务能力。
    private readonly int _limit = Math.Clamp(settings.GetValue<int?>("LiveDictation:AudienceConcurrency") ?? 48, 1, 128);
    private readonly SemaphoreSlim _first = new(Math.Clamp(settings.GetValue<int?>("LiveDictation:AudienceConcurrency") ?? 48, 1, 128));
    private readonly SemaphoreSlim _repeat = new(Math.Clamp((settings.GetValue<int?>("LiveDictation:AudienceConcurrency") ?? 48) / 2, 1, 64));

    private const string Reserve = """
        if redis.call('HEXISTS',KEYS[1],ARGV[1]) == 1 then return -1 end
        local done = tonumber(redis.call('HGET',KEYS[1],'done') or '0')
        local tries = tonumber(redis.call('HGET',KEYS[1],'tries') or '0')
        if done >= 3 or tries >= 5 then return -2 end
        if redis.call('SET',KEYS[2],ARGV[1],'NX','EX',115) == false then return -1 end
        redis.call('HINCRBY',KEYS[1],'tries',1)
        redis.call('HSET',KEYS[1],ARGV[1],'reserved')
        redis.call('EXPIRE',KEYS[1],ARGV[2])
        return tries
        """;
    private const string Finish = """
        if redis.call('GET',KEYS[2]) ~= ARGV[1] then return 0 end
        redis.call('DEL',KEYS[2])
        if ARGV[2] == 'done' then redis.call('HINCRBY',KEYS[1],'done',1) end
        if ARGV[2] == 'waiting' then
          redis.call('HINCRBY',KEYS[1],'tries',-1)
          redis.call('HDEL',KEYS[1],ARGV[1])
        else
          redis.call('HSET',KEYS[1],ARGV[1],ARGV[2])
        end
        return 1
        """;

    internal async Task<IActionResult?> RunAsync(EmergenceLiveRoom room, string visitor, string? clientId, byte[] pcm,
        Func<Task<IActionResult>> transcribe, CancellationToken ct)
    {
        if (!room.Audience || room.ExpiresAt is not { } expires || !room.Seen(visitor, AudienceAction.Arrival))
            return null;
        var ttl = (int)(expires - DateTime.UtcNow).TotalSeconds;
        if (ttl < 1) return null;
        var key = $"map:audience:speech:{{{room.Id}:{visitor}}}";
        var audio = Convert.ToHexString(SHA256.HashData(pcm));
        var token = Guid.TryParse(clientId, out var id) ? id.ToString("N") : audio;
        var receipt = $"{key}:{token}:{audio}";
        if (cache.TryGetValue<IActionResult>(receipt, out var previous)) return previous;
        var database = redis.GetDatabase();
        RedisKey[] keys = [key, key + ":busy"];
        long attempt = (long)await database.ScriptEvaluateAsync(Reserve, keys, [token, ttl]);
        if (attempt < 0) return null;
        var state = "waiting";
        bool repeat = false, admitted = false;
        try
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            // 500 人同时结束录音时按 48 路分 11 批。预留排队与网关处理时间，
            // 整段等待都占用同一访客的锁，等待超时返还机会，过期会场不再开始处理。
            deadline.CancelAfter(TimeSpan.FromSeconds(Math.Min(65, ttl)));
            if (attempt > 0 && _limit > 1)
            {
                await _repeat.WaitAsync(deadline.Token);
                repeat = true;
            }
            await _first.WaitAsync(deadline.Token);
            admitted = true;
            deadline.Token.ThrowIfCancellationRequested();
            if (expires <= DateTime.UtcNow) return null;
            state = "failed";
            var result = await transcribe();
            if (result is OkObjectResult)
            {
                state = "done";
                cache.Set(receipt, result, TimeSpan.FromMinutes(2));
            }
            return result;
        }
        catch (OperationCanceledException) when (state == "waiting" && !ct.IsCancellationRequested)
        {
            return null;
        }
        finally
        {
            if (admitted) _first.Release();
            if (repeat) _repeat.Release();
            await database.ScriptEvaluateAsync(Finish, keys, [token, state]);
        }
    }
}
