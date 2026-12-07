using System.Reflection;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>
/// 第一篇材料。什么都没放就点涌现时，用它当边界：方向只从这篇里长出来，
/// 而不是从系统菜单清单里凭空想。正文放在 Resources/emergence-sample.md，标题取第一行的一级标题。
/// </summary>
public static class EmergenceSample
{
    private static readonly Lazy<(string Title, string Content)> Loaded = new(Load);

    public static string Title => Loaded.Value.Title;
    public static string Content => Loaded.Value.Content;

    private static (string, string) Load()
    {
        var assembly = Assembly.GetExecutingAssembly();
        var name = assembly.GetManifestResourceNames().Single(x => x.EndsWith("emergence-sample.md", StringComparison.Ordinal));
        using var reader = new StreamReader(assembly.GetManifestResourceStream(name)!);
        var lines = reader.ReadToEnd().Replace("\r\n", "\n").Trim().Split('\n');
        var title = lines[0].TrimStart('#').Trim();
        return (title, string.Join('\n', lines.Skip(1)).Trim());
    }
}
