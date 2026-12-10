namespace PrdAgent.Core.Models;

public class MarketplaceSkillProjectUsage
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string SkillId { get; set; } = string.Empty;
    public string ProjectName { get; set; } = string.Empty;
    public string? Version { get; set; }
    public DateTime LastDownloadedAt { get; set; }
}
