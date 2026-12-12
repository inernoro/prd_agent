using System.Globalization;
using System.Text.Json;

namespace PrdAgent.Api.Services;

internal sealed record QuickCreationDurationEstimate(object Choice, int TargetSec, int AutoSec, int? FullSec,
    long? Chars, int Scenes, int[] GenerateMin, string Basis, bool TrialDefault, int[] TrialMin);
internal sealed record QuickCreationWorkEstimate(int Seconds, string Basis);
internal sealed record QuickCreationTimingSample(string TemplateId, int Seconds);

internal static class QuickCreationDuration
{
    private const double CharactersPerSecond = 4.2;
    private static readonly int[] Options = [60, 120, 180, 300, 600];
    private static readonly int[] AutomaticOptions = [60, 180, 300];

    internal static bool TryRead(JsonElement? value, out int? seconds)
    {
        seconds = null;
        if (value is not { } field || field.ValueKind == JsonValueKind.Null
            || (field.ValueKind == JsonValueKind.String && field.GetString() == "auto")) return true;
        if (field.ValueKind != JsonValueKind.Number || !field.TryGetInt32(out var target) || !Options.Contains(target))
            return false;
        seconds = target;
        return true;
    }

    internal static long CountCharacters(IEnumerable<string?> sources) =>
        sources.Sum(content => (long)(content?.Count(character => !char.IsWhiteSpace(character)) ?? 0));

    internal static int SpokenSeconds(long characters) => (int)Math.Round(characters / CharactersPerSecond);

    internal static bool IsWithinTarget(int actual, int target) => Math.Abs(actual - target) <= target * 0.15;

    private static int NarrationBudget(int seconds) => (int)Math.Round(seconds * CharactersPerSecond);

    internal static string StoryboardNarrationBudget(int seconds, int scenes)
    {
        var total = NarrationBudget(seconds);
        var perScene = (int)Math.Round((double)total / scenes);
        return $"本轮整片目标 {seconds} 秒，以此为准。约 {scenes} 幕，每幕旁白平均 {perScene} 个非空白字符。"
            + $"仅计算各幕 narration，标点也计入，画面描述和其他字段不计。全片旁白合计以 {total} 个非空白字符为目标。"
            + "分幕各讲一件事，按以上预算写完并检查每幕旁白长度后再提交。";
    }

    internal static string StoryboardCorrection(int seconds, long lastCharacters, int lastSeconds)
    {
        var difference = NarrationBudget(seconds) - lastCharacters;
        var adjustment = difference < 0 ? $"删减约 {-difference} 个字符" : $"增加约 {difference} 个字符";
        return $"上一次回复旁白共 {lastCharacters} 个非空白字符，估算 {lastSeconds} 秒。"
            + $"相对上次旁白{adjustment}，保留稿件事实，返回调整后的完整分镜。";
    }

    internal static int Adjust(int target, bool longer)
    {
        var index = Array.IndexOf(Options, target);
        return Options[Math.Clamp(index + (longer ? 1 : -1), 0, Options.Length - 1)];
    }

    internal static string Label(int seconds) => seconds < 60 ? $"{seconds} 秒" : $"{Math.Round(seconds / 60.0)} 分钟";

    internal static QuickCreationWorkEstimate? EstimateWork(IEnumerable<QuickCreationTimingSample> samples,
        string templateId, bool film, bool trial, int? targetSeconds)
    {
        var recent = samples.Where(sample => sample.Seconds > 0).OrderBy(sample => sample.Seconds).ToArray();
        var matching = recent.Where(sample => sample.TemplateId == templateId).ToArray();
        if (matching.Length >= 3)
            return new QuickCreationWorkEstimate(matching[matching.Length / 2].Seconds, "近期同风格同类任务的用时");
        if (recent.Length > 0)
            return new QuickCreationWorkEstimate(recent[recent.Length / 2].Seconds, "近期同类任务的用时，样本较少");
        if (!film) return null;
        var duration = Estimate(0, targetSeconds);
        var range = trial ? duration.TrialMin : duration.GenerateMin;
        return new QuickCreationWorkEstimate(range[1] * 60, "按成片目标和生成阶段估算，暂无历史用时");
    }

    internal static int[] EstimateRemainingWorkMinutes(int? targetSeconds)
    {
        var estimate = Estimate(0, targetSeconds);
        return [Math.Max(1, estimate.GenerateMin[0] - estimate.TrialMin[0]),
            Math.Max(1, estimate.GenerateMin[1] - estimate.TrialMin[1])];
    }

    internal static QuickCreationDurationEstimate Estimate(long characters, int? selection)
    {
        int? full = characters > 0 ? SpokenSeconds(characters) : null;
        var automatic = full is { } sourceSeconds
            ? AutomaticOptions.MinBy(seconds => Math.Abs(seconds - sourceSeconds * 0.35))
            : 60;
        var target = selection ?? automatic;
        var minutes = target / 60;
        int[] generation = [20 + 5 * minutes, 30 + 8 * minutes];
        var choice = selection is null ? $"自动取约 {Label(automatic)}{(full.HasValue ? "讲重点" : "")}" : $"按约 {Label(target)}写分镜";
        var basis = full is { } source ? $"稿件 {characters.ToString("N0", CultureInfo.InvariantCulture)} 字，全文照念约 {Label(source)}；{choice}"
            : $"内容来自对话；{choice}";
        return new QuickCreationDurationEstimate(selection.HasValue ? (object)selection.Value : "auto", target, automatic, full,
            full.HasValue ? characters : null, Math.Clamp((int)Math.Round(target / 14.0), 4, 40), generation, basis,
            target >= 180, [Math.Max(3, (int)Math.Round(generation[0] * 0.12)), Math.Max(5, (int)Math.Round(generation[1] * 0.15))]);
    }
}
