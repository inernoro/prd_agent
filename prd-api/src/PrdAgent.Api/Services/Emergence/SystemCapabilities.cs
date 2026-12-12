using PrdAgent.Core.Security;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>
/// 系统能做什么，一条一段，给人看也给模型看。取自正式的菜单和权限目录，随系统更新，
/// 不带路由、集合名这些内部信息。
/// </summary>
public static class SystemCapabilities
{
    public static IReadOnlyList<string> Paragraphs { get; } = Build();

    private static IReadOnlyList<string> Build()
    {
        var pages = AdminMenuCatalog.All
            .Where(x => x.Group is "tools" or "personal" && !string.IsNullOrWhiteSpace(x.Description))
            .Select(x => (Name: x.Label.Trim(), About: x.Description!.Trim()));
        var agents = AdminPermissionCatalog.All
            .Where(x => x.Key.EndsWith(".use", StringComparison.Ordinal) && !string.IsNullOrWhiteSpace(x.Description))
            .Select(x => (Name: x.Name.Trim(), About: x.Description!.Trim()));
        return pages.Concat(agents).DistinctBy(x => x.Name).Select(x => $"{x.Name}：{x.About}").ToList();
    }
}
