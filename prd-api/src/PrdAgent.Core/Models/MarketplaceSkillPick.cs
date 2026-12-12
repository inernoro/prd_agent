namespace PrdAgent.Core.Models;

/// <summary>
/// 海鲜市场的一条推荐：哪个技能、谁推荐的、一句理由。
///
/// 单独成表而不是加在 <see cref="MarketplaceSkill"/> 上：官方技能是代码里的虚拟条目，库里没有它们的行。
/// 推荐有保质期，过期后读取时不再返回，不用有人记得去撤。
/// </summary>
public class MarketplaceSkillPick
{
    /// <summary>一直挂着的推荐等于没人在推荐</summary>
    public static readonly TimeSpan Lifetime = TimeSpan.FromDays(14);
    public const int ReasonMaxChars = 40;

    /// <summary>就是技能 id：一个技能同时只有一条推荐，再推荐一次是更新</summary>
    public string Id { get; set; } = string.Empty;

    public string Reason { get; set; } = string.Empty;
    public string PickedByUserId { get; set; } = string.Empty;
    public string PickedByName { get; set; } = string.Empty;
    public string? PickedByAvatar { get; set; }
    public DateTime PickedAt { get; set; } = DateTime.UtcNow;

    /// <summary>理由收成一行；空的或太长都不收，返回 null</summary>
    public static string? NormalizeReason(string? reason)
    {
        var text = string.Join(' ', (reason ?? string.Empty).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return text.Length is > 0 and <= ReasonMaxChars ? text : null;
    }
}
