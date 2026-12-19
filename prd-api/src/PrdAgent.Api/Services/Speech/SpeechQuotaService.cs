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
        var ledgers = (await db.SpeechQuotaLedgers.Find(x => ids.Contains(x.Id) && x.Day == day)
            .Project(x => new { x.Id, x.Characters, x.QuickCreationCharacters, x.PreviewCharacters }).ToListAsync())
            .ToDictionary(x => x.Id);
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
        if (prior != null)
        {
            foreach (var entry in prior.Reservations.Where(entry => entry.Value.Active && entry.Value.ExpiresAt is { } until && until <= now))
            {
                var path = $"Reservations.{entry.Key}";
                await db.SpeechQuotaLedgers.UpdateOneAsync(Builders<SpeechQuotaLedger>.Filter.Eq(x => x.Id, id)
                    & Builders<SpeechQuotaLedger>.Filter.Eq($"{path}.Active", true)
                    & Builders<SpeechQuotaLedger>.Filter.Eq($"{path}.ExpiresAt", entry.Value.ExpiresAt),
                    Builders<SpeechQuotaLedger>.Update.Inc(x => x.ActiveRuns, -1).Unset(path), cancellationToken: CancellationToken.None);
            }
        }
        if (prior?.Reservations.ContainsKey(run.Id) == true) return !prior.Reservations[run.Id].Refunded;
        var filter = Builders<SpeechQuotaLedger>.Filter.Eq(x => x.Id, id)
            & Builders<SpeechQuotaLedger>.Filter.Eq(x => x.Day, day)
            & Builders<SpeechQuotaLedger>.Filter.Lt(x => x.ActiveRuns, run.ProfileSnapshot.MaxConcurrentRuns)
            & Builders<SpeechQuotaLedger>.Filter.Exists($"Reservations.{run.Id}", false);
        var characters = meterCharacters ? run.CharacterCount : 0;
        if (meterCharacters)
            filter &= Builders<SpeechQuotaLedger>.Filter.Lte(x => x.Characters, limit.Daily - characters);
        var update = Builders<SpeechQuotaLedger>.Update.Inc(x => x.Characters, characters).Inc(x => x.ActiveRuns, 1)
            .Set($"Reservations.{run.Id}", new SpeechQuotaReservation { Day = day, Characters = characters, ExpiresAt = expiresAt });
        if (quick)
            update = run.UsageSource == SpeechUsageSources.Preview
                ? update.Inc(x => x.PreviewCharacters, (long)run.CharacterCount)
                : update.Inc(x => x.QuickCreationCharacters, (long)run.CharacterCount);
        var result = await db.SpeechQuotaLedgers.UpdateOneAsync(filter, update, cancellationToken: CancellationToken.None);
        return result.ModifiedCount == 1;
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
            var adjusted = run.UsageSource switch
            {
                SpeechUsageSources.Preview => update.Inc(x => x.PreviewCharacters, -(long)unused),
                SpeechUsageSources.Narration => update.Inc(x => x.QuickCreationCharacters, -(long)unused),
                _ => update,
            };
            var result = await db.SpeechQuotaLedgers.UpdateOneAsync(refundFilter
                & Builders<SpeechQuotaLedger>.Filter.Eq($"Reservations.{run.Id}.Characters", run.CharacterCount),
                adjusted.Inc(x => x.Characters, -unused), cancellationToken: CancellationToken.None);
            if (result.ModifiedCount == 1) return;
            if (run.UsageSource is SpeechUsageSources.Preview or SpeechUsageSources.Narration)
            {
                var observed = await db.SpeechQuotaLedgers.UpdateOneAsync(refundFilter, adjusted, cancellationToken: CancellationToken.None);
                if (observed.ModifiedCount == 1) return;
            }
        }
        await db.SpeechQuotaLedgers.UpdateOneAsync(filter, update, cancellationToken: CancellationToken.None);
    }
}
