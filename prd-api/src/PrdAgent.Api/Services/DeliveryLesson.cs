using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace PrdAgent.Api.Services;

internal sealed record DeliveryScene(string Kind, string[] Labels, string? Value);

/// <summary>Only the server enables this contract. A lesson can describe actions but cannot supply drawing or scoring code.</summary>
internal static class DeliveryLesson
{
    internal const int Version = 2;
    internal const string Brief = """

        这是 MAP 互动教程。定稿按 input.deliveryCourse.lessonVersion = 2，课程根对象只写 lessonVersion、chapters、openQuestions、appliedCorrections。
        每章只写 title、narration、steps、basis、scene 和可选 practice。先教做法再让学员到独立的练习区做判断。每章只讲一个新动作，先后章不要整段重复。没有指定长度时讲稿每章约 40 至 75 字，重要例外不能删，细节保留在步骤和出处。练习章的讲稿用一个具体做法讲清易错点，不念问题、选项或答案。网页里的解答用原生 details 折叠。
        每章的 scene 只含 kind、labels 和必要时的 value。用最贴切的动作分镜，交接用 handoff（两端是人物角色，按交付方向），有明确时间用 clock，明确数量拆分用 split，单个条件触发一个动作用 decision，连续步骤用 sequence。选择不同镜头讲不同动作，不把各章都做成顺序图。
        labels 是本章 narration 中逐字连续出现的 2 至 3 个不同短语，每个 1 至 14 字，保留必要的否定与条件。split 仅用于确实要拆分的总量，value 是讲稿中出现的 2 至 400 的整数字符串。clock 的 value 是讲稿中实际时刻的 HH:mm 字符串。其他镜头不要写 value。
        decision 仅用两个标签，第一项为完整触发条件，第二项是这个条件下的角色和行动，按原句顺序分别逐字摘录。保留否定词，不能把相反情况画在一起。handoff 只写角色；sequence 逐步写动作。先让配音说清一条规则，再画图。讲稿每章最多 120 字，不在本章重复同一句；一章只教一个动作和与之相关的必要条件，完整条文和出处放入 steps、basis 与网页。相邻章节只补充新内容，不逐章念出同一组来源与裁定。
        优先让学员练习最容易误判的边界（如恰好到达时刻、刚好等于数量）、前置条件欠缺时能否结束、例外下谁应采取什么行动。有多个风险时尽量分配到不同章，题干与原文措辞一致，不能只考记忆角色。
        定稿前并排检查所有 narration。一个动作的完整时限、前提与例外集中在同一章讲一次，其余角色章聚焦各自的新动作。需要独立查阅的规则、作者裁定与原文出处放在各章 steps 和 basis。配音无需逐句念出处。跨章不得复读连续两句或一条长句。sequence 的每个标签都要包含行动，两个可比较的概念不能画成操作顺序。
        每个 clock、split 的 value 都要逐字出现在某题的 question 中，用它问“此时应该怎么办”，不要捏造其他数字。保留原文语境，题目不能仅复述答案。有未满足前提就不能继续的规则时，单独练习该反例。把时限、未完成前提、例外责任和数量边界分成不同题。章节足够时逐项练习，不用角色名称记忆题凑数。
        教程至少出两道不同情境的单选题，只有一章时出一道。把题分配在相关章节，每章最多一道，没有题时省略 practice。每题只含 question、answer、choices、correct。题干给具体条件，不透露正确选项。choices 是 2 至 4 个不同的简短行动（每项不超过 48 字），正确位置要有变化。干扰项是可能的误操作，不加新数字或假设。correct 是从 0 开始的整数下标。answer 必须以正确选项的原文起头，再说明理由和例外。basis 标出可查证的原文小节或作者裁定。选项不要带序号或对错提示。
        定稿先运行预检。待作者补答的草稿可暂缺分镜和选择题，不替作者填答案。作者补答后逐章重查场景、题目和答案。
        """;

    internal static bool Marked(JsonElement course) => course.ValueKind == JsonValueKind.Object
        && course.TryGetProperty("lessonVersion", out var version) && version.ValueKind == JsonValueKind.Number
        && version.TryGetInt32(out var value) && value == Version;

    private static string Compact(string value) =>
        string.Concat(value.Normalize(NormalizationForm.FormKC).Where(c => !char.IsWhiteSpace(c))).ToUpperInvariant();

    private static bool Labels(JsonElement obj, string name, int maxCount, int length, out string[] result)
    {
        result = [];
        if (!obj.TryGetProperty(name, out var items) || items.ValueKind != JsonValueKind.Array
            || items.GetArrayLength() < 2 || items.GetArrayLength() > maxCount
            || items.EnumerateArray().Any(v => v.ValueKind != JsonValueKind.String || v.GetString() is not { } s
                || s.Length > length || s.Trim() != s || s.Length == 0 || s.Any(char.IsControl))) return false;
        result = items.EnumerateArray().Select(v => v.GetString()!).ToArray();
        return result.Select(Compact).Distinct().Count() == result.Length;
    }

    private static DeliveryScene? Scene(JsonElement chapter)
    {
        var line = chapter.GetProperty("narration").GetString()!;
        if (!chapter.TryGetProperty("scene", out var scene) || scene.ValueKind != JsonValueKind.Object
            || !scene.TryGetProperty("kind", out var kind) || kind.ValueKind != JsonValueKind.String
            || !Labels(scene, "labels", 3, 14, out var names) || names.Any(s => !line.Contains(s, StringComparison.Ordinal))) return null;
        var type = kind.GetString()!;
        var hasValue = scene.TryGetProperty("value", out var node);
        if (type == "decision")
        {
            if (names.Length != 2 || hasValue) return null;
            var first = line.IndexOf(names[0], StringComparison.Ordinal);
            var second = line.IndexOf(names[1], first + names[0].Length, StringComparison.Ordinal);
            bool KeepsNegation(int start) => start == 0 || start > 0 && !"不未无非禁勿没别".Contains(line[start - 1]);
            return KeepsNegation(first) && KeepsNegation(second) ? new(type, names, null) : null;
        }
        if (type is "handoff" or "sequence")
            return !hasValue ? new(type, names, null) : null;
        if (!hasValue || node.ValueKind != JsonValueKind.String || node.GetString() is not { Length: > 0 and <= 5 } v) return null;
        if (type == "clock")
        {
            if (!TimeOnly.TryParseExact(v, "HH:mm", CultureInfo.InvariantCulture, DateTimeStyles.None, out _)) return null;
        }
        else if (type != "split" || v.StartsWith('0') || !int.TryParse(v, NumberStyles.None, CultureInfo.InvariantCulture, out var count)
            || count is < 2 or > 400) return null;
        return IncludesValue(line, v) ? new(type, names, v) : null;
    }

    private static bool IncludesValue(string text, string value) =>
        Regex.IsMatch(text, @"(?<![0-9.:])" + Regex.Escape(value) + @"(?![0-9]|[.:][0-9])",
            RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(200));

    // Short reminders can be necessary in two roles. Reject only entire passages copied between chapters.
    private static IEnumerable<string> Passages(string[] sentences)
    {
        for (var j = 0; j < sentences.Length; j++)
        {
            if (sentences[j].Length >= 32) yield return sentences[j];
            if (j > 0 && sentences[j - 1].Length + sentences[j].Length >= 24)
                yield return sentences[j - 1] + "\n" + sentences[j];
        }
    }

    internal static string? Problem(JsonElement course, bool creating = true)
    {
        if (!Marked(course)) return "教程未包含本次要求的互动版本，请按分镜和练习要求重新核对。";
        var questions = new HashSet<string>();
        var covered = new Dictionary<string, int>();
        var values = new HashSet<string>();
        var prompts = new List<string>();
        int i = 0;
        foreach (var ch in course.GetProperty("chapters").EnumerateArray())
        {
            i++;
            // Never invalidate an existing, confirmed narration when opening a historical course.
            if (creating)
            {
                var line = ch.GetProperty("narration").GetString()!;
                var sentences = line.Split(['。', '！', '？', '!', '?', '\n'], StringSplitOptions.RemoveEmptyEntries)
                    .Select(Compact).Where(s => s.Length >= 8).ToArray();
                if (line.Length > 120 || sentences.Distinct().Count() != sentences.Length)
                    return $"第 {i} 章只讲本章必要的条件、动作与例外，最多 120 字，勿重复整句。完整条文留在步骤和依据中。";
                foreach (var passage in Passages(sentences))
                {
                    if (!covered.TryAdd(passage, i))
                        return $"第 {i} 章和第 {covered[passage]} 章重复了同一段讲稿。合并说明，其他章节聚焦自己的动作，保留必要条件和例外。";
                }
            }
            var scene = Scene(ch);
            if (scene == null) return $"第 {i} 章的分镜缺失或与讲稿不符，请用本章原句中的短语和数值。";
            if (creating && scene.Value != null) values.Add(scene.Value);
            if (!ch.TryGetProperty("practice", out var p) || p.ValueKind == JsonValueKind.Null) continue;
            if (p.ValueKind != JsonValueKind.Object || !InformationDeliveryTemplates.IsText(p, "question", 300)
                || !InformationDeliveryTemplates.IsText(p, "answer", 800) || !Labels(p, "choices", 4, 48, out var choices)
                || !p.TryGetProperty("correct", out var correct) || correct.ValueKind != JsonValueKind.Number
                || !correct.TryGetInt32(out var index) || index < 0 || index >= choices.Length
                || !p.GetProperty("answer").GetString()!.TrimStart().StartsWith(choices[index], StringComparison.Ordinal))
                return $"第 {i} 章的选项或答案未对齐，请核对正确选项和依据。";
            var speech = Compact(ch.GetProperty("narration").GetString()!);
            var prompt = p.GetProperty("question").GetString()!;
            prompts.Add(prompt);
            var question = Compact(prompt);
            var explanation = Compact(p.GetProperty("answer").GetString()!);
            if (!questions.Add(question) || speech.Contains(question)
                || Regex.IsMatch(speech, @"参考答案|正确答案|正确选项|本题(答案|选)|答案是")
                || (explanation.Length > Compact(choices[index]).Length + 3 && speech.Contains(explanation)))
                return $"第 {i} 章请单独出题，讲解操作时不重复题目或念出答案。";
        }
        foreach (var value in values)
            if (!prompts.Any(prompt => IncludesValue(prompt, value)))
                return $"请在练习题干中保留分镜里的完整数值 {value} 和对应条件，考察此时应如何行动。";
        return questions.Count >= Math.Min(i, 2) ? null : "请在不同章节补齐两道有原文依据的互动练习。";
    }

    internal static IReadOnlyList<InformationDeliveryChapter> Bind(JsonElement course, IReadOnlyList<InformationDeliveryChapter> chapters)
    {
        if (Problem(course, creating: false) is { } reason) throw new InvalidOperationException(reason);
        return course.GetProperty("chapters").EnumerateArray()
            .Select((ch, i) => chapters[i] with { Scene = Scene(ch) }).ToArray();
    }
}
