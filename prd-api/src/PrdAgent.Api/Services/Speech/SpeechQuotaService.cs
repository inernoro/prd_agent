using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.Speech;

public sealed record SpeechQuotaStatus(int Base, int Daily, int Used, int Remaining, DateTime ResetsAt,
    DateTime? ExpandedUntil, bool IncludeQuickCreation, long QuickCreationCharacters, long PreviewCharacters);

public sealed class SpeechQuotaService(MongoDbContext db)
{
    public static string LedgerId(SpeechRun run) => LedgerId(run.Environment, run.OwnerUserId, run.ProfileId);
    private static string LedgerId(string environment, string owner, string profileId)
        => SpeechCapabilityPolicy.Hash($"{environment}:{owner}:{profileId}");

    public async Task<Dictionary<string, SpeechQuotaStatus>> StatusesAsync(SpeechSettings settings, string owner)
    {
        if (string.IsNullOrWhiteSpace(owner)) throw new SpeechException("SPEECH_USER_REQUIRED", "无法确认额度归属，请重新登录。", 401);
        var now = DateTime.UtcNow;
        var day = now.ToString("yyyy-MM-dd");
        var ids = settings.Profiles.Select(p => LedgerId(settings.Environment, owner, p.Id)).ToArray();
        var ledgers = (await db.SpeechQuotaLedgers.Find(x => ids.Contains(x.Id) && x.Day == day).ToListAsync())
            .ToDictionary(x => x.Id);
        // 查询余额也回收过期预留。否则已占满的额度会在下一次预留前就被余额检查拦截。
        foreach (var ledger in ledgers.Values.ToArray())
            if (await RecoverExpiredAsync(ledger, now))
                ledgers[ledger.Id] = await db.SpeechQuotaLedgers.Find(x => x.Id == ledger.Id).FirstAsync();
        return settings.Profiles.ToDictionary(p => p.Id, p =>
        {
            var ledger = ledgers.GetValueOrDefault(LedgerId(settings.Environment, owner, p.Id));
            var limit = SpeechQuotaPolicy.Resolve(p, settings.QuotaRules.FirstOrDefault(r => r.ProfileId == p.Id), owner, now);
            var used = ledger?.Characters ?? 0;
            return new SpeechQuotaStatus(limit.Base, limit.Daily, used, Math.Max(0, limit.Daily - used), now.Date.AddDays(1),
                limit.ExpandedUntil, limit.IncludeQuickCreation, ledger?.QuickCreationCharacters ?? 0, ledger?.PreviewCharacters ?? 0);
        });
    }

    public async Task<bool> ReserveAsync(SpeechRun run, DateTime? expiresAt = null, SpeechQuotaRule? rule = null)
    {
        if (string.IsNullOrWhiteSpace(run.OwnerUserId)) throw new SpeechException("SPEECH_USER_REQUIRED", "无法确认额度归属。", 401);
        var now = DateTime.UtcNow;
        var limit = SpeechQuotaPolicy.Resolve(run.ProfileSnapshot, rule, run.OwnerUserId, now);
        var quick = run.UsageSource is SpeechUsageSources.Preview or SpeechUsageSources.Narration;
        var meterCharacters = !quick || limit.IncludeQuickCreation;
        var id = LedgerId(run);
        var day = now.ToString("yyyy-MM-dd");
        run.QuotaLedgerId = id;
        try
        {
            await db.SpeechQuotaLedgers.UpdateOneAsync(x => x.Id == id,
                Builders<SpeechQuotaLedger>.Update.SetOnInsert(x => x.Id, id).SetOnInsert(x => x.Day, day)
                    .Set(x => x.OwnerUserId, run.OwnerUserId).Set(x => x.Environment, run.Environment).Set(x => x.ProfileId, run.ProfileId)
                    .SetOnInsert(x => x.Characters, 0).SetOnInsert(x => x.ActiveRuns, 0)
                    .SetOnInsert(x => x.Reservations, new Dictionary<string, SpeechQuotaReservation>()),
                new UpdateOptions { IsUpsert = true }, CancellationToken.None);
        }
        catch (MongoWriteException ex) when (ex.WriteError.Category == ServerErrorCategory.DuplicateKey) { }
        // 重置每日字符额度，但保留跨午夜仍在执行的并发槽位。
        await db.SpeechQuotaLedgers.UpdateOneAsync(Builders<SpeechQuotaLedger>.Filter.Eq(x => x.Id, id)
            & Builders<SpeechQuotaLedger>.Filter.Lt(x => x.Day, day),
            Builders<SpeechQuotaLedger>.Update.Set(x => x.Day, day).Set(x => x.Characters, 0)
                .Set(x => x.QuickCreationCharacters, 0).Set(x => x.PreviewCharacters, 0), cancellationToken: CancellationToken.None);
        var prior = await db.SpeechQuotaLedgers.Find(x => x.Id == id).FirstOrDefaultAsync();
        if (prior != null) await RecoverExpiredAsync(prior, now);
        if (prior?.Reservations.ContainsKey(run.Id) == true) return !prior.Reservations[run.Id].Refunded;
        var filter = Builders<SpeechQuotaLedger>.Filter.Eq(x => x.Id, id)
            & Builders<SpeechQuotaLedger>.Filter.Eq(x => x.Day, day)
            & Builders<SpeechQuotaLedger>.Filter.Lt(x => x.ActiveRuns, run.ProfileSnapshot.MaxConcurrentRuns)
            & Builders<SpeechQuotaLedger>.Filter.Exists($"Reservations.{run.Id}", false);
        var characters = meterCharacters ? run.CharacterCount : 0;
        if (meterCharacters)
            filter &= Builders<SpeechQuotaLedger>.Filter.Lte(x => x.Characters, limit.Daily - characters);
        var update = Builders<SpeechQuotaLedger>.Update.Inc(x => x.Characters, characters).Inc(x => x.ActiveRuns, 1)
            .Set($"Reservations.{run.Id}", new SpeechQuotaReservation
            {
                Day = day, Characters = characters, ExpiresAt = expiresAt, SubmittedCharacters = quick ? 0 : null,
            });
        var result = await db.SpeechQuotaLedgers.UpdateOneAsync(filter, update, cancellationToken: CancellationToken.None);
        return result.ModifiedCount == 1;
    }

    // 在每次调用前同时持久化发送进度和来源统计。明确未发送的拒绝按相反增量撤回。
    internal async Task AdjustQuickSubmissionAsync(SpeechRun run, int delta)
    {
        var submitted = run.SubmittedCharacters ?? 0;
        var next = submitted + delta;
        if (next < 0 || next > run.CharacterCount) throw new InvalidOperationException("配音提交进度超出预留范围。");
        var path = $"Reservations.{run.Id}";
        var now = DateTime.UtcNow;
        var day = now.ToString("yyyy-MM-dd");
        var f = Builders<SpeechQuotaLedger>.Filter;
        var filter = f.Eq(x => x.Id, run.QuotaLedgerId) & f.Eq($"{path}.Active", true)
            & f.Eq($"{path}.SubmittedCharacters", submitted) & f.Gt($"{path}.ExpiresAt", now);
        var progress = Builders<SpeechQuotaLedger>.Update.Set($"{path}.SubmittedCharacters", next);
        var counted = run.UsageSource == SpeechUsageSources.Preview
            ? progress.Inc(x => x.PreviewCharacters, (long)delta)
            : progress.Inc(x => x.QuickCreationCharacters, (long)delta);
        var result = await db.SpeechQuotaLedgers.UpdateOneAsync(filter & f.Eq(x => x.Day, day)
            & f.Eq($"{path}.Day", day), counted);
        // 跨日任务仍可继续，但当日统计不接收前一日的预留。
        if (result.MatchedCount == 0)
            result = await db.SpeechQuotaLedgers.UpdateOneAsync(filter & f.Lt($"{path}.Day", day), progress);
        if (result.MatchedCount == 0)
            throw new SpeechException("NARRATION_RESERVATION_LOST", "配音额度预留已失效，请重试。", 409);
        run.SubmittedCharacters = next;
    }

    private async Task<bool> RecoverExpiredAsync(SpeechQuotaLedger ledger, DateTime now)
    {
        var expired = false;
        foreach (var (key, reservation) in ledger.Reservations)
        {
            if (!reservation.Active || reservation.ExpiresAt is not { } until || until > now) continue;
            expired = true;
            var path = $"Reservations.{key}";
            var f = Builders<SpeechQuotaLedger>.Filter;
            var filter = f.Eq(x => x.Id, ledger.Id) & f.Eq(x => x.Day, ledger.Day)
                & f.Eq($"{path}.Active", true) & f.Eq($"{path}.ExpiresAt", until)
                & f.Eq($"{path}.SubmittedCharacters", reservation.SubmittedCharacters);
            var update = Builders<SpeechQuotaLedger>.Update.Inc(x => x.ActiveRuns, -1).Unset(path);
            if (reservation.Day == ledger.Day && reservation.SubmittedCharacters is { } submitted && submitted < reservation.Characters)
                update = update.Inc(x => x.Characters, submitted - reservation.Characters);
            await db.SpeechQuotaLedgers.UpdateOneAsync(filter, update);
        }
        return expired;
    }

    public async Task ReleaseAsync(SpeechRun run, bool refund)
    {
        if (run.QuotaLedgerId == null) return;
        var filter = Builders<SpeechQuotaLedger>.Filter.Eq(x => x.Id, run.QuotaLedgerId)
            & Builders<SpeechQuotaLedger>.Filter.Eq($"Reservations.{run.Id}.Active", true);
        var update = Builders<SpeechQuotaLedger>.Update.Inc(x => x.ActiveRuns, -1).Unset($"Reservations.{run.Id}");
        // 分段中断只退尚未发送的部分。先按原始预留记录判定是否扣过额度，避免配置切换后误退。
        var unused = refund ? run.CharacterCount : Math.Max(0, run.CharacterCount - (run.SubmittedCharacters ?? run.CharacterCount));
        if (unused > 0)
        {
            var day = DateTime.UtcNow.ToString("yyyy-MM-dd");
            var refundFilter = filter & Builders<SpeechQuotaLedger>.Filter.Eq(x => x.Day, day)
                & Builders<SpeechQuotaLedger>.Filter.Eq($"Reservations.{run.Id}.Day", day);
            var result = await db.SpeechQuotaLedgers.UpdateOneAsync(refundFilter
                & Builders<SpeechQuotaLedger>.Filter.Eq($"Reservations.{run.Id}.Characters", run.CharacterCount),
                update.Inc(x => x.Characters, -unused), cancellationToken: CancellationToken.None);
            if (result.ModifiedCount == 1) return;
        }
        await db.SpeechQuotaLedgers.UpdateOneAsync(filter, update, cancellationToken: CancellationToken.None);
    }
}
