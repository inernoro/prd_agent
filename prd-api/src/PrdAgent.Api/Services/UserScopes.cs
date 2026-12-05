using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services;

/// <summary>
/// 用户管理里「一类人」的唯一判据。概况上的计数和点进去的名单必须是同一群人，
/// 所以计数（UserInsightsController）和名单筛选（UsersController.GetUsers 的 scope 参数）都只从这里取口径。
/// </summary>
public static class UserScopes
{
    public const string Active7 = "active7";
    public const string Idle30 = "idle30";
    public const string Never = "never";
    public const string NoPermission = "noperm";
    public const string NoSso = "nosso";
    public const string Bot = "bot";
    public const string Human = "human";
    public const string Disabled = "disabled";
    public const string Locked = "locked";

    public static readonly IReadOnlyList<string> All = new[] { Active7, Idle30, Never, NoPermission, NoSso, Bot, Human, Disabled, Locked };

    /// <summary>历史数据可能没有 UserType 字段，按人类对待，所以用「不是机器人」而不是「等于人类」。</summary>
    public static FilterDefinition<User> HumanFilter => Builders<User>.Filter.Ne(u => u.UserType, UserType.Bot);

    /// <summary>
    /// 返回 null 表示未知口径（调用方当作不筛选）。<see cref="Locked"/> 依赖 Redis，不能写成 Mongo 条件，
    /// 由 <see cref="FindLockedUsernamesAsync"/> 单独处理。
    /// </summary>
    public static FilterDefinition<User>? Filter(string scope, DateTime nowUtc)
    {
        var f = Builders<User>.Filter;
        return scope switch
        {
            // 「活跃」与 users.LastActiveAt 同口径：成功的写操作才算，打开页面和轮询不算
            Active7 => f.Gte(u => u.LastActiveAt, nowUtc.AddDays(-7)),
            Idle30 => f.And(HumanFilter, f.Or(f.Eq(u => u.LastActiveAt, null), f.Lt(u => u.LastActiveAt, nowUtc.AddDays(-30)))),
            Never => f.And(HumanFilter, f.Eq(u => u.LastActiveAt, null), f.Eq(u => u.LastLoginAt, null)),
            // 业务角色 ADMIN 没设系统角色时兜底为 admin，其余兜底为 none（什么功能都用不了）
            NoPermission => f.And(HumanFilter, f.Ne(u => u.Role, UserRole.ADMIN),
                f.Or(f.Eq(u => u.SystemRoleKey, null), f.Eq(u => u.SystemRoleKey, string.Empty), f.Eq(u => u.SystemRoleKey, "none"))),
            NoSso => f.And(HumanFilter, f.Or(f.Eq(u => u.MiduoSsoSubjectHash, null), f.Eq(u => u.MiduoSsoSubjectHash, string.Empty))),
            Bot => f.Eq(u => u.UserType, UserType.Bot),
            Human => HumanFilter,
            Disabled => f.Eq(u => u.Status, UserStatus.Disabled),
            _ => null,
        };
    }

    /// <summary>登录锁定只存在 Redis，按用户名逐个查。人数上限 2000，超出只查最近活跃的那部分。</summary>
    public static async Task<List<string>> FindLockedUsernamesAsync(MongoDbContext db, ILoginAttemptService loginAttempts, CancellationToken ct)
    {
        var usernames = await db.Users.Find(HumanFilter)
            .SortByDescending(u => u.LastActiveAt)
            .Limit(2000)
            .Project(u => u.Username)
            .ToListAsync(ct);
        var locked = new List<string>();
        foreach (var batch in usernames.Chunk(32))
        {
            var remaining = await Task.WhenAll(batch.Select(name => loginAttempts.GetLockoutRemainingSecondsAsync(name)));
            for (var i = 0; i < batch.Length; i++)
            {
                if (remaining[i] > 0) locked.Add(batch[i]);
            }
        }
        return locked;
    }
}
