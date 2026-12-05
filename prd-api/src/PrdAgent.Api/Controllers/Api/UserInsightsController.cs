using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Caching.Memory;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Api.Filters;
using PrdAgent.Api.Json;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 用户管理的统计与动态（只读）：概况、某个人最近做了什么、团队动态。
///
/// 口径（交付时写给用户看的也是这几条）：
/// - 「在用」= 当天至少有一次成功的写操作（apirequestlogs 里 POST/PUT/PATCH/DELETE 且状态码小于 400），
///   与 users.LastActiveAt 同口径；打开页面、轮询不算。
/// - 模型调用来自 llmrequestlogs；花费只汇总 CostStatus=priced 的调用（美元），算不出钱的单独计数，不当成 0。
/// - 各功能用量来自 activity_logs（白名单操作记录），不是页面浏览。
/// - 按天分桶用北京时间（UTC+8）。
/// </summary>
[ApiController]
[Route("api/users/insights")]
[Authorize]
[AdminController("users", AdminPermissionCatalog.UsersRead)]
public class UserInsightsController : ControllerBase
{
    private const int OverviewDays = 28;
    private const int PersonDays = 30;
    private const string Tz = "+08:00";
    private static readonly TimeSpan TzOffset = TimeSpan.FromHours(8);
    private static readonly string[] WriteMethods = { "POST", "PUT", "PATCH", "DELETE" };
    private const string SystemModule = "system";

    private readonly MongoDbContext _db;
    private readonly ILoginAttemptService _loginAttempts;
    private readonly IConfiguration _cfg;
    private readonly IMemoryCache _cache;

    public UserInsightsController(MongoDbContext db, ILoginAttemptService loginAttempts, IConfiguration cfg, IMemoryCache cache)
    {
        _db = db;
        _loginAttempts = loginAttempts;
        _cfg = cfg;
        _cache = cache;
    }

    // ───────────────────────── 时间窗 ─────────────────────────

    private sealed record Window(DateTime StartUtc, List<string> Dates)
    {
        public int IndexOf(string date) => Dates.IndexOf(date);
    }

    private static Window BuildWindow(int days, DateTime nowUtc)
    {
        var todayLocal = (nowUtc + TzOffset).Date;
        var startLocal = todayLocal.AddDays(-(days - 1));
        var startUtc = DateTime.SpecifyKind(startLocal - TzOffset, DateTimeKind.Utc);
        var dates = Enumerable.Range(0, days).Select(i => startLocal.AddDays(i).ToString("yyyy-MM-dd")).ToList();
        return new Window(startUtc, dates);
    }

    private static BsonDocument DayExpr(string field) =>
        new("$dateToString", new BsonDocument { { "format", "%Y-%m-%d" }, { "date", field }, { "timezone", Tz } });

    private static BsonDocument ToDouble(string field) =>
        new("$convert", new BsonDocument { { "input", field }, { "to", "double" }, { "onError", 0 }, { "onNull", 0 } });

    // ───────────────────────── 概况 ─────────────────────────

    /// <summary>概况：成员计数、每天在用人数、模型调用与花费、各功能谁在用、新成员、久未活跃、最近的管理操作。</summary>
    [HttpGet("overview")]
    public async Task<IActionResult> Overview(CancellationToken ct)
    {
        // 概况是聚合，几十秒内反复打开不必重算
        var data = await _cache.GetOrCreateAsync("users-insights-overview", async entry =>
        {
            entry.AbsoluteExpirationRelativeToNow = TimeSpan.FromSeconds(90);
            return await BuildOverviewAsync(ct);
        });
        return Ok(ApiResponse<UserInsightsOverview>.Ok(data!));
    }

    private async Task<UserInsightsOverview> BuildOverviewAsync(CancellationToken ct)
    {
        var nowUtc = DateTime.UtcNow;
        var w = BuildWindow(OverviewDays, nowUtc);
        var n = OverviewDays;
        var uf = Builders<User>.Filter;

        var humans = await _db.Users.Find(UserScopes.HumanFilter).Project(u => u.UserId).ToListAsync(ct);

        // 成员计数：每个都能点进同口径的名单
        async Task<int> CountScope(string scope) => (int)await _db.Users.CountDocumentsAsync(UserScopes.Filter(scope, nowUtc)!, cancellationToken: ct);
        var countsTask = Task.WhenAll(
            CountScope(UserScopes.Active7), CountScope(UserScopes.Idle30), CountScope(UserScopes.Never),
            CountScope(UserScopes.NoPermission), CountScope(UserScopes.NoSso), CountScope(UserScopes.Bot),
            CountScope(UserScopes.Disabled));
        var newTask = _db.Users.CountDocumentsAsync(uf.And(UserScopes.HumanFilter, uf.Gte(u => u.CreatedAt, nowUtc.AddDays(-30))), cancellationToken: ct);
        var lockedTask = UserScopes.FindLockedUsernamesAsync(_db, _loginAttempts, ct);

        // 每天在用的人：(日, 人) 去重
        var apiMatch = Builders<ApiRequestLog>.Filter.And(
            Builders<ApiRequestLog>.Filter.Gte(x => x.StartedAt, w.StartUtc),
            Builders<ApiRequestLog>.Filter.In(x => x.Method, WriteMethods),
            Builders<ApiRequestLog>.Filter.Lt(x => x.StatusCode, 400),
            Builders<ApiRequestLog>.Filter.In(x => x.UserId, humans));
        var activePairsTask = _db.ApiRequestLogs.Aggregate()
            .Match(apiMatch)
            .Group(new BsonDocument("_id", new BsonDocument { { "d", DayExpr("$StartedAt") }, { "u", "$UserId" } }))
            .ToListAsync(ct);

        // 模型调用：(日, 人) 一次聚合，日合计与人合计都从它来
        var llmMatch = Builders<LlmRequestLog>.Filter.And(
            Builders<LlmRequestLog>.Filter.Gte(x => x.StartedAt, w.StartUtc),
            Builders<LlmRequestLog>.Filter.Ne(x => x.UserId, null),
            Builders<LlmRequestLog>.Filter.Ne(x => x.UserId, string.Empty));
        var llmTask = AggregateLlmByDayUserAsync(llmMatch, ct);

        // 各功能：(模块, 日, 人) 操作次数
        var featureTask = _db.ActivityLogs.Aggregate()
            .Match(Builders<ActivityLog>.Filter.And(
                Builders<ActivityLog>.Filter.Gte(x => x.CreatedAt, w.StartUtc),
                Builders<ActivityLog>.Filter.Ne(x => x.Module, SystemModule)))
            .Group(new BsonDocument
            {
                { "_id", new BsonDocument { { "m", "$Module" }, { "d", DayExpr("$CreatedAt") }, { "u", "$ActorId" } } },
                { "c", new BsonDocument("$sum", 1) },
            })
            .ToListAsync(ct);

        var newcomersTask = _db.Users.Find(uf.And(UserScopes.HumanFilter, uf.Gte(u => u.CreatedAt, nowUtc.AddDays(-30))))
            .SortByDescending(u => u.CreatedAt).Limit(8).ToListAsync(ct);
        var idleTask = _db.Users.Find(UserScopes.Filter(UserScopes.Idle30, nowUtc)!)
            .SortBy(u => u.LastActiveAt).Limit(8).ToListAsync(ct);
        var adminOpsTask = _db.ActivityLogs.Find(x => x.Module == SystemModule)
            .SortByDescending(x => x.CreatedAt).Limit(8).ToListAsync(ct);

        await Task.WhenAll(countsTask, newTask, lockedTask, activePairsTask, llmTask, featureTask, newcomersTask, idleTask, adminOpsTask);
        var counts = await countsTask;

        // 在用
        var activeByDay = new HashSet<string>[n];
        for (var i = 0; i < n; i++) activeByDay[i] = new HashSet<string>(StringComparer.Ordinal);
        foreach (var doc in await activePairsTask)
        {
            var id = doc["_id"].AsBsonDocument;
            if (!id["d"].IsString || !id["u"].IsString) continue;
            var idx = w.IndexOf(id["d"].AsString);
            if (idx >= 0) activeByDay[idx].Add(id["u"].AsString);
        }
        int DistinctIn(int from, int to) => Enumerable.Range(from, to - from + 1).SelectMany(i => activeByDay[i]).Distinct().Count();

        // 模型调用
        var llmRows = await llmTask;
        var callsDaily = new int[n];
        var failedDaily = new int[n];
        var costDaily = new double[n];
        var unpriced = 0;
        var callsByUser = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var r in llmRows)
        {
            var idx = w.IndexOf(r.Date);
            if (idx < 0) continue;
            callsDaily[idx] += r.Calls;
            failedDaily[idx] += r.Failed;
            costDaily[idx] += r.CostUsd;
            unpriced += r.Unpriced;
            callsByUser[r.UserId] = callsByUser.GetValueOrDefault(r.UserId) + r.Calls;
        }
        int SumRange(int[] a, int from, int to) => a.Skip(from).Take(to - from + 1).Sum();
        double SumRangeD(double[] a, int from, int to) => a.Skip(from).Take(to - from + 1).Sum();

        // 各功能
        var moduleLabels = ActivityActionRegistry.Modules
            .Where(m => m.Key != SystemModule)
            .GroupBy(m => m.Key).ToDictionary(g => g.Key, g => g.First().Label, StringComparer.Ordinal);
        var featureAcc = moduleLabels.Keys.ToDictionary(k => k, _ => (Daily: new int[n], ByUser: new Dictionary<string, int>(StringComparer.Ordinal)), StringComparer.Ordinal);
        foreach (var doc in await featureTask)
        {
            var id = doc["_id"].AsBsonDocument;
            var module = id["m"].IsString ? id["m"].AsString : string.Empty;
            var user = id["u"].IsString ? id["u"].AsString : string.Empty;
            var idx = w.IndexOf(id["d"].IsString ? id["d"].AsString : string.Empty);
            if (idx < 0 || !featureAcc.TryGetValue(module, out var acc) || string.IsNullOrEmpty(user)) continue;
            var c = doc["c"].ToInt32();
            acc.Daily[idx] += c;
            acc.ByUser[user] = acc.ByUser.GetValueOrDefault(user) + c;
        }
        var features = featureAcc.Select(kv => new UserInsightsFeature(
                kv.Key, moduleLabels[kv.Key], kv.Value.ByUser.Count, kv.Value.Daily.Sum(), kv.Value.Daily,
                kv.Value.ByUser.OrderByDescending(x => x.Value).Take(5).Select(x => new UserInsightsUserCount(x.Key, x.Value)).ToList()))
            .OrderByDescending(f => f.Users).ThenByDescending(f => f.Actions)
            .ToList();

        var topLlm = callsByUser.OrderByDescending(x => x.Value).Take(6).Select(x => new UserInsightsUserCount(x.Key, x.Value)).ToList();
        var newcomers = await newcomersTask;
        var idle = await idleTask;
        var adminOps = await adminOpsTask;

        var peopleIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var f in features) foreach (var u in f.TopUsers) peopleIds.Add(u.UserId);
        foreach (var u in topLlm) peopleIds.Add(u.UserId);
        foreach (var op in adminOps) { peopleIds.Add(op.ActorId); if (!string.IsNullOrEmpty(op.TargetId)) peopleIds.Add(op.TargetId); }
        var people = await LoadPeopleAsync(peopleIds, newcomers.Concat(idle), ct);

        var last = n - 1;
        return new UserInsightsOverview
        {
            GeneratedAt = nowUtc,
            Dates = w.Dates,
            Members = new UserInsightsMembers(
                Humans: humans.Count, Bots: counts[5], New30: (int)await newTask,
                Active7: counts[0], Idle30: counts[1], Never: counts[2], NoPermission: counts[3], NoSso: counts[4],
                Disabled: counts[6], Locked: (await lockedTask).Count),
            Active = new UserInsightsActive(
                Daily: activeByDay.Select(s => s.Count).ToList(),
                Today: activeByDay[last].Count, Yesterday: activeByDay[last - 1].Count,
                Last7: DistinctIn(n - 7, last), Prev7: DistinctIn(n - 14, n - 8)),
            Llm = new UserInsightsLlm(
                DailyCalls: callsDaily.ToList(), DailyFailed: failedDaily.ToList(),
                DailyCostUsd: costDaily.Select(v => Math.Round(v, 4)).ToList(),
                Last7Calls: SumRange(callsDaily, n - 7, last), Prev7Calls: SumRange(callsDaily, n - 14, n - 8),
                Last7CostUsd: Math.Round(SumRangeD(costDaily, n - 7, last), 2), Prev7CostUsd: Math.Round(SumRangeD(costDaily, n - 14, n - 8), 2),
                UnpricedCalls: unpriced),
            Features = features,
            TopLlmUsers = topLlm,
            Newcomers = newcomers.Select(u => u.UserId).ToList(),
            IdleUsers = idle.Select(u => u.UserId).ToList(),
            AdminOps = adminOps.Select(ToEvent).ToList(),
            People = people,
        };
    }

    // ───────────────────────── 某个人 ─────────────────────────

    /// <summary>某个人近 30 天：账号、做过的事（含管理员对他的操作）、模型调用、各功能用量、所在群组。</summary>
    [HttpGet("people/{userId}")]
    public async Task<IActionResult> Person(string userId, CancellationToken ct)
    {
        var user = await _db.Users.Find(u => u.UserId == userId).FirstOrDefaultAsync(ct);
        if (user == null) return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));

        var nowUtc = DateTime.UtcNow;
        var w = BuildWindow(PersonDays, nowUtc);
        var since30 = nowUtc.AddDays(-30);

        var lockTask = _loginAttempts.GetLockoutRemainingSecondsAsync(user.Username);
        var eventsTask = _db.ActivityLogs.Find(Builders<ActivityLog>.Filter.Or(
                Builders<ActivityLog>.Filter.Eq(x => x.ActorId, userId),
                Builders<ActivityLog>.Filter.And(
                    Builders<ActivityLog>.Filter.Eq(x => x.Module, SystemModule),
                    Builders<ActivityLog>.Filter.Eq(x => x.TargetId, userId))))
            .SortByDescending(x => x.CreatedAt).Limit(100).ToListAsync(ct);
        var featureTask = _db.ActivityLogs.Aggregate()
            .Match(Builders<ActivityLog>.Filter.And(
                Builders<ActivityLog>.Filter.Eq(x => x.ActorId, userId),
                Builders<ActivityLog>.Filter.Gte(x => x.CreatedAt, w.StartUtc),
                Builders<ActivityLog>.Filter.Ne(x => x.Module, SystemModule)))
            .Group(new BsonDocument { { "_id", "$Module" }, { "c", new BsonDocument("$sum", 1) } })
            .ToListAsync(ct);
        var activeDaysTask = _db.ApiRequestLogs.Aggregate()
            .Match(Builders<ApiRequestLog>.Filter.And(
                Builders<ApiRequestLog>.Filter.Eq(x => x.UserId, userId),
                Builders<ApiRequestLog>.Filter.Gte(x => x.StartedAt, w.StartUtc),
                Builders<ApiRequestLog>.Filter.In(x => x.Method, WriteMethods),
                Builders<ApiRequestLog>.Filter.Lt(x => x.StatusCode, 400)))
            .Group(new BsonDocument { { "_id", DayExpr("$StartedAt") }, { "c", new BsonDocument("$sum", 1) } })
            .ToListAsync(ct);

        var llmMatch = Builders<LlmRequestLog>.Filter.And(
            Builders<LlmRequestLog>.Filter.Eq(x => x.UserId, userId),
            Builders<LlmRequestLog>.Filter.Gte(x => x.StartedAt, w.StartUtc));
        var llmDailyTask = AggregateLlmByDayUserAsync(llmMatch, ct);
        var llmTotalsTask = _db.LlmRequestLogs.Aggregate().Match(llmMatch)
            .Group(new BsonDocument
            {
                { "_id", BsonNull.Value },
                { "in", new BsonDocument("$sum", new BsonDocument("$ifNull", new BsonArray { "$InputTokens", 0 })) },
                { "out", new BsonDocument("$sum", new BsonDocument("$ifNull", new BsonArray { "$OutputTokens", 0 })) },
            })
            .ToListAsync(ct);
        var llmCallerTask = _db.LlmRequestLogs.Aggregate().Match(llmMatch)
            .Group(new BsonDocument
            {
                { "_id", new BsonDocument("$ifNull", new BsonArray { "$AppCallerCodeDisplayName", new BsonDocument("$ifNull", new BsonArray { "$AppCallerCode", "未标注" }) }) },
                { "c", new BsonDocument("$sum", 1) },
            })
            .Sort(new BsonDocument("c", -1)).Limit(8)
            .ToListAsync(ct);
        var llmRecentTask = _db.LlmRequestLogs.Find(llmMatch)
            .SortByDescending(x => x.StartedAt).Limit(10)
            .Project(x => new { x.Id, x.StartedAt, x.AppCallerCodeDisplayName, x.AppCallerCode, x.Model, x.DurationMs, x.Status })
            .ToListAsync(ct);

        var groupsTask = _db.GroupMembers.Find(m => m.UserId == userId).Project(m => m.GroupId).ToListAsync(ct);
        var runsTask = _db.ImageGenRuns.CountDocumentsAsync(r => r.OwnerAdminId == userId && r.CreatedAt >= since30, cancellationToken: ct);
        var imagesTask = _db.ImageGenRunItems.CountDocumentsAsync(i => i.OwnerAdminId == userId && i.CreatedAt >= since30, cancellationToken: ct);
        var defectsSubmittedTask = _db.DefectReports.CountDocumentsAsync(d => d.ReporterId == userId && !d.IsDeleted && d.CreatedAt >= since30, cancellationToken: ct);
        var defectsReceivedTask = _db.DefectReports.CountDocumentsAsync(d => d.AssigneeId == userId && !d.IsDeleted && d.CreatedAt >= since30, cancellationToken: ct);

        await Task.WhenAll(lockTask, eventsTask, featureTask, activeDaysTask, llmDailyTask, llmTotalsTask, llmCallerTask, llmRecentTask,
            groupsTask, runsTask, imagesTask, defectsSubmittedTask, defectsReceivedTask);

        var groupIds = await groupsTask;
        var groups = new List<UserInsightsGroup>();
        if (groupIds.Count > 0)
        {
            var groupDocs = await _db.Groups.Find(g => groupIds.Contains(g.GroupId)).ToListAsync(ct);
            var memberCounts = await _db.GroupMembers.Aggregate()
                .Match(Builders<GroupMember>.Filter.In(m => m.GroupId, groupIds))
                .Group(m => m.GroupId, g => new { GroupId = g.Key, Count = g.Count() })
                .ToListAsync(ct);
            var countMap = memberCounts.ToDictionary(x => x.GroupId, x => x.Count);
            groups = groupDocs.Select(g => new UserInsightsGroup(g.GroupId, string.IsNullOrWhiteSpace(g.GroupName) ? g.GroupId : g.GroupName, countMap.GetValueOrDefault(g.GroupId))).ToList();
        }

        var callsDaily = new int[PersonDays];
        var failedDaily = new int[PersonDays];
        double cost = 0;
        var unpriced = 0;
        foreach (var r in await llmDailyTask)
        {
            var idx = w.IndexOf(r.Date);
            if (idx < 0) continue;
            callsDaily[idx] += r.Calls;
            failedDaily[idx] += r.Failed;
            cost += r.CostUsd;
            unpriced += r.Unpriced;
        }
        var totals = (await llmTotalsTask).FirstOrDefault();
        var moduleLabels = ActivityActionRegistry.Modules.GroupBy(m => m.Key).ToDictionary(g => g.Key, g => g.First().Label, StringComparer.Ordinal);

        var events = await eventsTask;
        var people = await LoadPeopleAsync(events.Select(e => e.ActorId).Append(userId), Enumerable.Empty<User>(), ct);
        var remaining = await lockTask;

        var result = new UserInsightsPerson
        {
            User = new UserInsightsAccount(
                user.UserId, user.Username, user.DisplayName, user.Role.ToString(), user.Status.ToString(), user.UserType.ToString(),
                user.UserType == UserType.Bot ? user.BotKind?.ToString() : null, user.AvatarFileName, AvatarUrlBuilder.Build(_cfg, user),
                user.CreatedAt, user.LastLoginAt, user.LastActiveAt, remaining > 0, remaining, user.SystemRoleKey,
                user.PermAllow?.Count ?? 0, user.PermDeny?.Count ?? 0, user.MiduoSsoSubjectMasked, user.MiduoSsoBoundAt, user.MustResetPassword),
            Dates = w.Dates,
            ActiveDays = (await activeDaysTask).Count(d => d["_id"].IsString && w.IndexOf(d["_id"].AsString) >= 0),
            Llm = new UserInsightsPersonLlm(
                Calls: callsDaily.Sum(), Failed: failedDaily.Sum(),
                InputTokens: totals == null ? 0 : totals["in"].ToInt64(), OutputTokens: totals == null ? 0 : totals["out"].ToInt64(),
                CostUsd: Math.Round(cost, 2), UnpricedCalls: unpriced,
                DailyCalls: callsDaily.ToList(), DailyFailed: failedDaily.ToList(),
                ByCaller: (await llmCallerTask).Select(d => new UserInsightsNameCount(d["_id"].IsString ? d["_id"].AsString : "未标注", d["c"].ToInt32())).ToList(),
                Recent: (await llmRecentTask).Select(x => new UserInsightsLlmCall(
                    x.Id, x.StartedAt, string.IsNullOrWhiteSpace(x.AppCallerCodeDisplayName) ? (x.AppCallerCode ?? "未标注") : x.AppCallerCodeDisplayName!,
                    x.Model, x.DurationMs, x.Status)).ToList()),
            Features = (await featureTask)
                .Where(d => d["_id"].IsString)
                .Select(d => new UserInsightsModuleCount(d["_id"].AsString, moduleLabels.GetValueOrDefault(d["_id"].AsString, d["_id"].AsString), d["c"].ToInt32()))
                .OrderByDescending(x => x.Count).ToList(),
            ImageRuns = (int)await runsTask,
            Images = (int)await imagesTask,
            DefectsSubmitted = (int)await defectsSubmittedTask,
            DefectsReceived = (int)await defectsReceivedTask,
            Groups = groups,
            Events = events.Select(ToEvent).ToList(),
            People = people,
        };
        return Ok(ApiResponse<UserInsightsPerson>.Ok(result));
    }

    // ───────────────────────── 团队动态 ─────────────────────────

    /// <summary>团队动态：按时间倒序，before 翻页（传上一页最后一条的 createdAt）。</summary>
    [HttpGet("feed")]
    public async Task<IActionResult> Feed([FromQuery] string? module = null, [FromQuery] DateTime? before = null, [FromQuery] int limit = 40, CancellationToken ct = default)
    {
        limit = Math.Clamp(limit, 1, 100);
        var b = Builders<ActivityLog>.Filter;
        var filter = b.Empty;
        if (!string.IsNullOrWhiteSpace(module)) filter &= b.Eq(x => x.Module, module.Trim());
        if (before.HasValue) filter &= b.Lt(x => x.CreatedAt, before.Value.ToUniversalTime());
        var rows = await _db.ActivityLogs.Find(filter).SortByDescending(x => x.CreatedAt).Limit(limit + 1).ToListAsync(ct);
        var hasMore = rows.Count > limit;
        if (hasMore) rows = rows.Take(limit).ToList();
        var people = await LoadPeopleAsync(rows.Select(r => r.ActorId).Concat(rows.Where(r => r.Module == SystemModule && !string.IsNullOrEmpty(r.TargetId)).Select(r => r.TargetId!)), Enumerable.Empty<User>(), ct);
        var modules = ActivityActionRegistry.Modules.Select(m => new UserInsightsModule(m.Key, m.Label)).ToList();
        return Ok(ApiResponse<UserInsightsFeed>.Ok(new UserInsightsFeed(rows.Select(ToEvent).ToList(), hasMore, modules, people)));
    }

    // ───────────────────────── 公共 ─────────────────────────

    private sealed record LlmDayUser(string Date, string UserId, int Calls, int Failed, double CostUsd, int Unpriced);

    private async Task<List<LlmDayUser>> AggregateLlmByDayUserAsync(FilterDefinition<LlmRequestLog> match, CancellationToken ct)
    {
        var docs = await _db.LlmRequestLogs.Aggregate()
            .Match(match)
            .Group(new BsonDocument
            {
                { "_id", new BsonDocument { { "d", DayExpr("$StartedAt") }, { "u", "$UserId" } } },
                { "calls", new BsonDocument("$sum", 1) },
                { "failed", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { new BsonDocument("$eq", new BsonArray { "$Status", "failed" }), 1, 0 })) },
                // 金额字段在不同驱动版本下可能存成字符串或 Decimal128，统一转换；只汇总算出了钱的调用
                { "cost", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { new BsonDocument("$eq", new BsonArray { "$CostStatus", "priced" }), ToDouble("$EstimatedCostUsd"), 0 })) },
                { "unpriced", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray {
                    new BsonDocument("$and", new BsonArray {
                        new BsonDocument("$eq", new BsonArray { "$Status", "succeeded" }),
                        new BsonDocument("$ne", new BsonArray { "$CostStatus", "priced" }) }), 1, 0 })) },
            })
            .ToListAsync(ct);
        return docs.Select(d =>
        {
            var id = d["_id"].AsBsonDocument;
            return new LlmDayUser(
                id["d"].IsString ? id["d"].AsString : string.Empty,
                id["u"].IsString ? id["u"].AsString : string.Empty,
                d["calls"].ToInt32(), d["failed"].ToInt32(), d["cost"].ToDouble(), d["unpriced"].ToInt32());
        }).ToList();
    }

    private static UserInsightsEvent ToEvent(ActivityLog l) =>
        new(l.Id, l.CreatedAt, l.ActorId, l.Module, l.ModuleLabel, l.ActionLabel, l.TargetId, l.TargetTitle);

    private async Task<Dictionary<string, UserInsightsPersonRef>> LoadPeopleAsync(IEnumerable<string> ids, IEnumerable<User> loaded, CancellationToken ct)
    {
        var map = new Dictionary<string, UserInsightsPersonRef>(StringComparer.Ordinal);
        foreach (var u in loaded) map[u.UserId] = ToRef(u);
        var missing = ids.Where(id => !string.IsNullOrEmpty(id) && !map.ContainsKey(id)).Distinct(StringComparer.Ordinal).ToList();
        if (missing.Count > 0)
        {
            var users = await _db.Users.Find(u => missing.Contains(u.UserId)).ToListAsync(ct);
            foreach (var u in users) map[u.UserId] = ToRef(u);
        }
        return map;
    }

    private UserInsightsPersonRef ToRef(User u) => new(
        u.UserId, u.Username, u.DisplayName, u.UserType.ToString(), u.UserType == UserType.Bot ? u.BotKind?.ToString() : null,
        u.AvatarFileName, AvatarUrlBuilder.Build(_cfg, u), u.CreatedAt, u.LastActiveAt);
}

// ───────────────────────── 响应体 ─────────────────────────

public sealed record UserInsightsPersonRef(string UserId, string Username, string DisplayName, string UserType, string? BotKind,
    string? AvatarFileName, string? AvatarUrl, DateTime CreatedAt, DateTime? LastActiveAt);
public sealed record UserInsightsUserCount(string UserId, int Count);
public sealed record UserInsightsNameCount(string Name, int Count);
public sealed record UserInsightsModule(string Key, string Label);
public sealed record UserInsightsModuleCount(string Module, string Label, int Count);
public sealed record UserInsightsEvent(string Id, DateTime CreatedAt, string ActorId, string Module, string ModuleLabel, string ActionLabel, string? TargetId, string? TargetTitle);
public sealed record UserInsightsMembers(int Humans, int Bots, int New30, int Active7, int Idle30, int Never, int NoPermission, int NoSso, int Disabled, int Locked);
public sealed record UserInsightsActive(List<int> Daily, int Today, int Yesterday, int Last7, int Prev7);
public sealed record UserInsightsLlm(List<int> DailyCalls, List<int> DailyFailed, List<double> DailyCostUsd, int Last7Calls, int Prev7Calls, double Last7CostUsd, double Prev7CostUsd, int UnpricedCalls);
public sealed record UserInsightsFeature(string Module, string Label, int Users, int Actions, int[] Daily, List<UserInsightsUserCount> TopUsers);
public sealed record UserInsightsGroup(string GroupId, string Name, int MemberCount);
public sealed record UserInsightsLlmCall(string Id, DateTime StartedAt, string Caller, string Model, long? DurationMs, string Status);
public sealed record UserInsightsPersonLlm(int Calls, int Failed, long InputTokens, long OutputTokens, double CostUsd, int UnpricedCalls,
    List<int> DailyCalls, List<int> DailyFailed, List<UserInsightsNameCount> ByCaller, List<UserInsightsLlmCall> Recent);
public sealed record UserInsightsAccount(string UserId, string Username, string DisplayName, string Role, string Status, string UserType, string? BotKind,
    string? AvatarFileName, string? AvatarUrl, DateTime CreatedAt, DateTime? LastLoginAt, DateTime? LastActiveAt, bool IsLocked, int LockoutRemainingSeconds,
    string? SystemRoleKey, int PermAllowCount, int PermDenyCount, string? MiduoSsoSubjectMasked, DateTime? MiduoSsoBoundAt, bool MustResetPassword);
public sealed record UserInsightsFeed(List<UserInsightsEvent> Items, bool HasMore, List<UserInsightsModule> Modules, Dictionary<string, UserInsightsPersonRef> People);

public sealed class UserInsightsOverview
{
    public DateTime GeneratedAt { get; init; }
    public List<string> Dates { get; init; } = new();
    public UserInsightsMembers Members { get; init; } = null!;
    public UserInsightsActive Active { get; init; } = null!;
    public UserInsightsLlm Llm { get; init; } = null!;
    public List<UserInsightsFeature> Features { get; init; } = new();
    public List<UserInsightsUserCount> TopLlmUsers { get; init; } = new();
    public List<string> Newcomers { get; init; } = new();
    public List<string> IdleUsers { get; init; } = new();
    public List<UserInsightsEvent> AdminOps { get; init; } = new();
    public Dictionary<string, UserInsightsPersonRef> People { get; init; } = new();
}

public sealed class UserInsightsPerson
{
    public UserInsightsAccount User { get; init; } = null!;
    public List<string> Dates { get; init; } = new();
    public int ActiveDays { get; init; }
    public UserInsightsPersonLlm Llm { get; init; } = null!;
    public List<UserInsightsModuleCount> Features { get; init; } = new();
    public int ImageRuns { get; init; }
    public int Images { get; init; }
    public int DefectsSubmitted { get; init; }
    public int DefectsReceived { get; init; }
    public List<UserInsightsGroup> Groups { get; init; } = new();
    public List<UserInsightsEvent> Events { get; init; } = new();
    public Dictionary<string, UserInsightsPersonRef> People { get; init; } = new();
}
