using System.Buffers.Binary;
using System.Diagnostics;
using System.IO.Compression;
using System.Security.Cryptography;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.WebUtilities;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static partial class ApiLogQueries
{
    // 只在同站点的日志接口携带短期凭据。没有正文、分页令牌或整批排序键。
    internal sealed class ResumeCache(IDataProtectionProvider provider, HttpContext context, TimeProvider? clock = null,
        ICacheManager? cache = null, string? project = null)
    {
        internal const string Name = "map-log-baseline";
        private const int MaxEncoded = 3500;
        internal const int MaxPayload = 16 * 1024;
        public TimeProvider Clock { get; } = clock ?? TimeProvider.System;
        private readonly IDataProtector _protector = provider.CreateProtector("PrdAgent.ApiLogs.Resume.v1");
        private readonly IDataProtector _shared = provider.CreateProtector("PrdAgent.ApiLogs.Default.v1");
        private static readonly TimeSpan CacheBudget = TimeSpan.FromMilliseconds(150);

        // 只给同一 CDS 项目、实际集合、默认谓词的 MAP 实例共享。用途和键都与浏览器隔离。
        private string? SharedKey(string collection, string scope)
        {
            if (cache == null || string.IsNullOrWhiteSpace(project)) return null;
            var id = new BsonDocument { { "project", project }, { "collection", collection }, { "scope", scope } };
            return "map:logs:default:v1:" + Convert.ToHexString(SHA256.HashData(id.ToBson()));
        }

        public async Task<BsonDocument?> ReadSharedAsync(string collection, string scope, CancellationToken ct)
        {
            if (SharedKey(collection, scope) is not { } key) return null;
            try
            {
                var data = await cache!.GetAsync<byte[]>(key).WaitAsync(CacheBudget, ct);
                if (data == null) return null;
                if (data.Length > MaxPayload + 1024) throw new InvalidDataException();
                var bytes = _shared.CreateProtector(key).Unprotect(data);
                if (bytes.Length > MaxPayload) throw new InvalidDataException();
                return BsonSerializer.Deserialize<BsonDocument>(bytes);
            }
            catch (Exception ex)
            {
                ct.ThrowIfCancellationRequested();
                ResumeFailure(ex);
                return null;
            }
        }

        public async Task WriteSharedAsync(string collection, string scope, byte[] payload, DateTimeOffset expires,
            CancellationToken ct)
        {
            var ttl = expires - Clock.GetUtcNow();
            if (ttl <= TimeSpan.Zero || ttl > TimeSpan.FromMinutes(30) || payload.Length > MaxPayload ||
                SharedKey(collection, scope) is not { } key) return;
            var data = _shared.CreateProtector(key).Protect(payload);
            await cache!.SetAsync(key, data, ttl).WaitAsync(CacheBudget, ct);
            Serilog.Log.Information("API 日志已保存共享核对摘要 EncodedBytes={EncodedBytes}", data.Length);
        }

        public BsonDocument? Read()
        {
            if (context.Request.Cookies[Name] is not { Length: > 0 and <= MaxEncoded } encoded) return null;
            byte[] data;
            try { data = _protector.Unprotect(WebEncoders.Base64UrlDecode(encoded)); }
            catch (Exception ex) when (ex is CryptographicException or FormatException)
            {
                // 过期密钥、其他应用的同名 Cookie 和损坏的客户端输入都不作为统计依据。
                return null;
            }
            var buffer = new byte[MaxPayload];
            if (!BrotliDecoder.TryDecompress(data, buffer, out var n)) return null;
            return BsonSerializer.Deserialize<BsonDocument>(buffer[..n]);
        }

        public void Write(BsonDocument doc, DateTimeOffset expires)
        {
            var payload = doc.ToBson();
            if (expires <= Clock.GetUtcNow() || payload.Length > MaxPayload) return;
            var buffer = new byte[MaxEncoded];
            if (!BrotliEncoder.TryCompress(payload, buffer, out var n, quality: 1, window: 16)) return;
            var encoded = WebEncoders.Base64UrlEncode(_protector.Protect(buffer[..n]));
            if (encoded.Length > MaxEncoded) return;
            context.Response.Cookies.Append(Name, encoded, new CookieOptions
            {
                Path = context.Request.PathBase.Add("/api/logs/api").Value, Expires = expires,
                Secure = true, HttpOnly = true, SameSite = SameSiteMode.Strict
            });
            Serilog.Log.Information("API 日志已保存短时核对凭据 EncodedBytes={EncodedBytes}", encoded.Length);
        }
    }

    private sealed record ResumeProof(byte[] Digest, MetadataCache.Options Options, bool Server);

    private sealed record DefaultBaseline(BsonDocument Data, IReadOnlyList<Position> Keys, long Bytes,
        TimeProvider Clock, DateTimeOffset SharedAt)
    {
        public bool Expired => Data["expires"].AsInt64 <= Clock.GetUtcNow().ToUnixTimeMilliseconds();
    }

    // 默认系统日志是 logs.read 授权后的全局视图。只有排除 running 和固定路径这
    // 两项时才允许复用统计依据，任何额外条件都不进入。翻页仍用原来的查看者作用域。
    private static string? DefaultScope(FilterDefinition<ApiRequestLog> filter, OpenTime cutoff, int size) =>
        size == 30 && DefaultPaths(filter, cutoff) is { } paths
            ? Convert.ToHexString(SHA256.HashData(new BsonDocument("excludedPaths", paths).ToBson()))
            : null;

    // 固定长度编码覆盖每一项的位置、原 ID 和毫秒。无法无损编码的历史键仍走原查询。
    private static byte[]? Digest(IReadOnlyList<Position> keys)
    {
        using var digest = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        Span<byte> bytes = stackalloc byte[24 * 64];
        var offset = 0;
        foreach (var key in keys)
        {
            if (key.Original != null || key.Time == null) return null;
            key.Packed.TryWriteBytes(bytes[offset..]);
            BinaryPrimitives.WriteInt64LittleEndian(bytes[(offset + 16)..], key.Millis);
            offset += 24;
            if (offset != bytes.Length) continue;
            digest.AppendData(bytes);
            offset = 0;
        }
        digest.AppendData(bytes[..offset]);
        return digest.GetHashAndReset();
    }

    private static async Task SaveAsync(HistoryCache history, string defaultScope, IMongoCollection<ApiRequestLog> logs,
        Block block, ResumeCache? resume, bool issueCookie, CancellationToken ct)
    {
        if (block.Checkpoint is not { } cp || !Metadata.TryGetValue(logs.Database, out var meta) ||
            meta.At(cp.Stamp) is not { } options || cp.Source.Expired) return;
        try
        {
            if (Digest(block.Keys) is not { } digest) return;
            var doc = new BsonDocument
            {
                { "collection", logs.CollectionNamespace.FullName }, { "scope", defaultScope },
                { "expires", block.Lifetime.AbsoluteEnd.ToUnixTimeMilliseconds() },
                { "cutoff", new BsonDateTime(block.Cutoff.At!.Value) }, { "total", block.Total!.Value },
                { "floor", new BsonDateTime(block.Keys[^1].Millis) },
                { "stamp", cp.Stamp.ToBsonDocument() }, { "anchor", cp.Anchor }, { "pending", cp.Deferred },
                { "verified", cp.Verified }, { "digest", digest },
                { "values", options.Values }, { "completed", options.Completed }
            };
            if (cp.Active != null) doc.Add("active", cp.Active.Ids).Add("bytes", cp.Active.Bytes);
            // 只有完成本次精确统计或全部增量核对才更新。保留本次查询 30 分钟的绝对上限，
            // 不延长任何用户的分页、Cookie 或登录有效期。发布后不再改变该文档。
            var payload = doc.ToBson();
            if (payload.Length > ResumeCache.MaxPayload) return;
            // 完整统计、首次核实、换进程后立即更新。连续普通刷新至多每分钟写一次。
            var now = block.Lifetime.Clock.GetUtcNow();
            var last = history.DefaultProof?.SharedAt ?? DateTimeOffset.MinValue;
            var publish = resume != null && (issueCookie || now - last >= TimeSpan.FromMinutes(1));
            if (block.Bytes + payload.Length <= 1024 * 1024)
                history.DefaultProof = new(doc, block.Keys, block.Bytes, block.Lifetime.Clock, publish ? now : last);
            if (resume == null) return;
            if (issueCookie)
            {
                var cookie = doc.Clone().AsBsonDocument;
                cookie["scope"] = block.Address.Scope;
                cookie["expires"] = cp.Source.Expires.ToUnixTimeMilliseconds();
                resume.Write(cookie, cp.Source.Expires);
            }
            if (publish)
                await resume.WriteSharedAsync(logs.CollectionNamespace.FullName, defaultScope, payload,
                    block.Lifetime.AbsoluteEnd, ct);
        }
        catch (Exception ex) { ct.ThrowIfCancellationRequested(); ResumeFailure(ex); }
    }

    // 不放入 History，不发布选项。只有 InspectAsync 验证后的新窗口才可翻页。
    private static Block? Restore(HistoryCache history, string defaultScope, IMongoCollection<ApiRequestLog> logs,
        string scope, TimeProvider clock, ResumeCache? browser, BsonDocument? shared = null)
    {
        try
        {
            bool Matches(BsonDocument? value, string expected) =>
                value != null && value["collection"] == logs.CollectionNamespace.FullName && value["scope"] == expected &&
                value["expires"].AsInt64 > clock.GetUtcNow().ToUnixTimeMilliseconds();
            var stored = history.DefaultProof;
            var local = Matches(stored?.Data, defaultScope);
            var server = local || Matches(shared, defaultScope);
            var doc = local ? stored!.Data : server ? shared : browser?.Read();
            if (doc == null || (!server && !Matches(doc, scope))) return null;
            var source = new QueryLifetime(clock, DateTimeOffset.FromUnixTimeMilliseconds(doc["expires"].AsInt64));
            if (source.Expired) return null;
            var active = doc.TryGetValue("active", out var ids) ? new ActiveRows(ids.AsBsonArray, doc["bytes"].AsInt64) : null;
            return new Block(new Address(string.Empty, scope), 0, doc["total"].AsInt64,
                local ? stored!.Keys : [], local ? stored!.Bytes : 0, source)
            {
                Cutoff = new OpenTime(doc["cutoff"].ToUniversalTime(), true),
                Floor = doc.GetValue("floor", BsonNull.Value) as BsonDateTime,
                Checkpoint = new Checkpoint(BsonSerializer.Deserialize<WriteStamp>(doc["stamp"].AsBsonDocument),
                    doc["anchor"], doc["pending"].AsBsonArray, active, source, doc["verified"].AsBoolean),
                Proof = new ResumeProof(doc["digest"].AsByteArray,
                    new MetadataCache.Options(doc["values"].AsBsonDocument, doc["completed"].AsBsonDocument), server)
            };
        }
        catch (Exception ex) { ResumeFailure(ex); return null; }
    }

    private static void ResumeFailure(Exception ex)
    {
        ProbeFailures.Record();
        Serilog.Log.Warning("API 日志短期核对凭据不可用，保留完整统计路径。Failure={Failure}", ex.GetType().Name);
    }

    private static async Task<Block?> RebuildAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, Block previous, int take, int appended, long started, CancellationToken ct)
    {
        var query = logs.Aggregate(new AggregateOptions
        {
            Hint = new BsonDocument("$natural", -1), AllowDiskUse = false,
            MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit)
        });
        if (appended > 0) query = query.Skip(appended);
        var match = previous.Cutoff.Apply(filter);
        if (previous.Checkpoint!.Active?.Ids is { Count: > 0 } active)
            match &= new BsonDocument("_id", new BsonDocument("$nin", active));
        var ranked = await query.Limit(take + 4096).Match(match)
            .AppendStage<BsonDocument>(CountCandidates(take, null))
            .AppendStage<BsonDocument>(new BsonDocument("$project", new BsonDocument("ids", OrderedPositions())))
            .FirstOrDefaultAsync(ct);
        // 原窗口已逐键去重。按原顺序验证整批摘要也能排除重复、漏项和错位，
        // 无须再给每行构造一个反转后的 BSON 数组和一张三万项的键表。
        if (ranked?["ids"] is not BsonArray pairs || pairs.Count != take) return null;
        var keys = new Position[take];
        long bytes = 0;
        for (var i = 0; i < take; i++)
        {
            if (pairs[i] is not BsonArray { Count: 2 } pair) return null;
            keys[i] = Position.From(pair[1], pair[0]);
            bytes += keys[i].Bytes;
        }
        if (Digest(keys) is not { } digest || !digest.AsSpan().SequenceEqual(previous.Proof!.Digest)) return null;
        return previous with { Keys = keys, Bytes = bytes };
    }
}
