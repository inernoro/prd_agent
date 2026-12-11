using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Controllers.Api.MarketplaceSkills;

internal static class SkillProjectUsage
{
    public const string ProjectHeader = "X-Marketplace-Project";
    public const int ProjectNameMaxLength = 80;
    public const string InvalidProjectMessage = "项目名称最多 80 个字符，且不能包含控制字符";

    // 请求头使用百分号编码，支持中文等非 ASCII 项目名。
    public static bool TryReadProjectName(HttpRequest request, out string projectName)
    {
        projectName = string.Empty;
        if (!request.Headers.TryGetValue(ProjectHeader, out var values)) return true;
        if (values.Count != 1 || values[0] is not { Length: <= ProjectNameMaxLength * 12 } encoded) return false;

        var decoded = Uri.UnescapeDataString(encoded);
        if (decoded.Any(char.IsControl)) return false;

        try
        {
            projectName = Regex.Replace(decoded.Normalize(NormalizationForm.FormKC).Trim(), @"\s+", " ");
        }
        catch (ArgumentException)
        {
            return false;
        }

        return projectName.Length <= ProjectNameMaxLength;
    }

    public static Task RecordAsync(MongoDbContext db, string skillId, string projectName, string? version)
    {
        if (projectName.Length == 0) return Task.CompletedTask;

        var key = $"{skillId}\0{projectName.ToUpperInvariant()}";
        var id = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key)));
        var update = Builders<MarketplaceSkillProjectUsage>.Update
            .SetOnInsert(x => x.SkillId, skillId)
            .SetOnInsert(x => x.ProjectName, projectName)
            .Set(x => x.Version, version)
            .CurrentDate(x => x.LastDownloadedAt);

        return db.MarketplaceSkillProjectUsages.UpdateOneAsync(x => x.Id == id, update,
            new UpdateOptions { IsUpsert = true }, CancellationToken.None);
    }

    public static async Task<Dictionary<string, int>> CountBySkillAsync(MongoDbContext db, IEnumerable<string> ids, CancellationToken ct)
    {
        var skillIds = ids.Distinct(StringComparer.Ordinal).ToArray();
        if (skillIds.Length == 0) return new();

        var counts = await db.MarketplaceSkillProjectUsages.Aggregate()
            .Match(Builders<MarketplaceSkillProjectUsage>.Filter.In(x => x.SkillId, skillIds))
            .Group(x => x.SkillId, items => new { SkillId = items.Key, Count = items.Count() })
            .ToListAsync(ct);

        return counts.ToDictionary(x => x.SkillId, x => x.Count, StringComparer.Ordinal);
    }
}
