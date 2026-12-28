using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace PrdAgent.Api.Services;

// 只有显式开放学习的体验项目才会出现在目录中。学习权限与源码、编程池权限分开。
internal sealed record ProjectLesson(string Id, string Title, string EntryUrl, string Version, string Scope, string Answers)
{
    internal static IEnumerable<ProjectLesson> Published(IConfiguration configuration)
    {
        foreach (var section in configuration.GetSection("InfraConnections:CodeProjects").GetChildren())
        {
            var lesson = section.GetSection("Lesson");
            if (!lesson.Exists()) continue;
            var version = lesson["Version"];
            var answers = lesson["Answers"];
            var path = lesson["Path"];
            var title = lesson["Title"];
            var source = section["PreviewUrl"]?.TrimEnd('/');
            var branch = section["GitRef"];
            if (string.IsNullOrWhiteSpace(title) || title.Length > 100
                || !Regex.IsMatch(section.Key, @"\A[a-z0-9][a-z0-9-]{0,62}\z")
                || !Regex.IsMatch(version ?? "", @"\A[A-Za-z0-9:_-]{1,100}\z")
                || !Regex.IsMatch(answers ?? "", @"\A[012]{1,200}\z")
                || !Regex.IsMatch(path ?? "", @"\A/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.html\z")
                || branch?.StartsWith("codex/", StringComparison.Ordinal) != true
                || !Uri.TryCreate(source, UriKind.Absolute, out var preview)
                || preview.Scheme != Uri.UriSchemeHttps || preview.UserInfo.Length != 0
                || source != preview.GetLeftPart(UriPartial.Authority))
                continue;

            // 绑定项目和材料版本。样式重新部署不清空进度，换仓库、分支或题库不能串用。
            string?[] parts = [section.Key, section["Origin"], section["ProjectId"], section["CodeProjectId"],
                section["GitRepository"], branch, source, path, version, answers];
            if (parts.Any(string.IsNullOrWhiteSpace)) continue;
            var scope = Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(parts)));
            yield return new(section.Key, title.Trim(), source + path, version!, scope, answers!);
        }
    }

    // 数字是三选一的选择，下一个动作只能确认反馈。复练只接收本轮答错的题。
    internal bool CanReplay(IEnumerable<string> history)
    {
        var order = Answers;
        var wrong = new System.Text.StringBuilder();
        var index = 0;
        var awaitingNext = false;
        foreach (var action in history)
        {
            if (index == order.Length)
            {
                if (action != "retry" || wrong.Length == 0) return false;
                order = wrong.ToString();
                wrong.Clear();
                index = 0;
            }
            else if (awaitingNext)
            {
                if (action != "next") return false;
                awaitingNext = false;
                index++;
            }
            else
            {
                if (action is not ("0" or "1" or "2")) return false;
                if (action[0] != order[index]) wrong.Append(order[index]);
                awaitingNext = true;
            }
        }
        return true;
    }
}

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class LessonChange
{
    public string? Op { get; init; }
    public string? Version { get; init; }
    public string? Revision { get; init; }
    public JsonElement Action { get; init; }
    public JsonElement History { get; init; }

    private static string? ParseAction(JsonElement item) => item.ValueKind switch
    {
        JsonValueKind.Number when item.TryGetInt32(out var n) && n is >= 0 and <= 2 => n.ToString(System.Globalization.CultureInfo.InvariantCulture),
        JsonValueKind.String when item.GetString() is "next" or "retry" => item.GetString(),
        _ => null
    };

    internal string[]? Apply(ProjectLesson lesson, ProjectLessonProgress current)
    {
        if (Version != lesson.Version || Revision != current.Revision) return null;
        var noHistory = History.ValueKind == JsonValueKind.Undefined;
        var noAction = Action.ValueKind == JsonValueKind.Undefined;
        if (Op == "reset" && noAction && noHistory) return [];

        string[] history;
        if (Op == "step" && noHistory && ParseAction(Action) is { } step)
            history = [.. current.History, step];
        else if (Op == "import" && current.AllowImport && noAction &&
                 History.ValueKind == JsonValueKind.Array && History.GetArrayLength() > 0)
        {
            var result = new List<string>();
            foreach (var item in History.EnumerateArray())
            {
                if (ParseAction(item) is not { } action) return null;
                result.Add(action);
            }
            history = result.ToArray();
        }
        else return null;
        return lesson.CanReplay(history) ? history : null;
    }
}
