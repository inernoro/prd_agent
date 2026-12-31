using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal sealed record DeliveryScene(string Kind, string[] Labels, string? Value)
{
    // Render-time only. A model-supplied field cannot put unrelated text in the film.
    internal string? Excerpt { get; init; }
}

/// <summary>Only the server enables this contract. A lesson can describe actions but cannot supply drawing or scoring code.</summary>
internal static class DeliveryLesson
{
    internal const int Version = 2;
    internal const string Brief = """

        这是 MAP 互动教程。定稿按 input.deliveryCourse.lessonVersion = 2，课程根对象只写 lessonVersion、chapters、openQuestions、appliedCorrections。
        每章只写 title、narration、steps、basis、scene 和可选 shots、practice。先想清楚学员学完会做哪一个决定，标题用学员在现场会问的问题或会做的动作。讲稿、图解、练习都教同一个判断。先教做法再让学员到独立的练习区做判断。每章只讲一个新动作，先后章不要整段重复。没有指定长度时讲稿每章约 40 至 75 字，重要例外不能删，细节保留在步骤和出处。练习章的讲稿用一个具体做法讲清易错点，不念问题、选项或答案。网页里的解答用原生 details 折叠。
        每章的 scene 只含 kind、labels 和必要时的 value。用最贴切的动作分镜，交接用 handoff（两端是人物角色，按交付方向），有明确时间用 clock，明确数量拆分用 split，单个条件触发一个动作用 decision，澄清容易弄反的说法用 correction，先后操作用 sequence，同一内容有几种并列选择时用 options（每个标签是一个同等可选的做法，不画先后或交接）。从保留的原件提炼要点用 extract（标签为原件和提炼结果，原件一直可见），找出资料缺口并补齐用 complete（标签为缺口和补充动作），这两类各写两个标签。选择不同镜头讲不同动作，不把各章都做成顺序图。
        labels 是本章 narration 中逐字连续出现的 2 至 3 个不同短语，每个 1 至 14 字，保留必要的否定与条件。split 仅用于确实要拆分的总量，value 是讲稿中出现的 2 至 400 的整数字符串。clock 的 value 是讲稿中实际时刻的 HH:mm 字符串。其他镜头不要写 value。
        decision 仅用两个标签，第一项为完整触发条件，第二项是这个条件下的角色和行动，用独立的陈述句“完整条件，完整行动。”，两项逐字摘录，逗号前后各一项。不得截取半句、跳过否定或拼接不同条件。多层条件交代完整再画，无法压短就用另一个真实动作作图，不省略前提。handoff 用主动句“A 把材料交给 B”，按先后写两个角色。sequence 按讲稿出现顺序逐步写动作。options 只写同一句里明确可以任选的做法，不把禁止动作当选择。先让配音说清一条规则，再画图。讲稿每章最多 120 字，不在本章重复同一句；一章只教一个动作和与之相关的必要条件，完整条文和出处放入 steps、basis 与网页。相邻章节只补充新内容，不逐章念出同一组来源与裁定。
        如果要纠正误读，优先用 correction 分镜演示易错说法和经核实的事实，不能把误解和可能的后果画成建议。只写两个标签，完整对应一句“有人误以为……，其实……。”，右边必须是资料或作者裁定支持的澄清，不能只说猜想。不要为凑图编造错误规则。也可以先用 decision 演示省略造成的后果，再用 correction 演示纠正。不要把错误说法里的动作标成正确选项。
        basis 第一项优先标出能直接决定练习答案的原文。资料有标题和小节时，格式为《资料标题》小节名，原句「逐字连续引文」。每条只取真实小节中唯一出现的原话，不改标点、语气或数字，不自行补写。关键例外也要引到。若 extract 或 complete 要演示提取或补回的关键原话，请把这段原话完整保留在第二个标签和配音里，并在本章 basis 用同一段 4 至 10 字的原句定位，须带上改变含义的否定和限定词。其他出处逐项另列。无标题或原文未明确时不要编造引文，保留来源与相应作者裁定。涉及不同媒介时，让学员遇到歧义会找到证据并作出行动，不只考媒介的名称。
        优先让学员练习最容易误判的边界（如恰好到达时刻、刚好等于数量）、前置条件欠缺时能否结束、例外下谁应采取什么行动。有多个风险时尽量分配到不同章，题干与原文措辞一致，不能只考记忆角色。
        定稿前并排检查所有 narration。一个动作的完整时限、前提与例外集中在同一章讲一次，其余角色章聚焦各自的新动作。需要独立查阅的规则、作者裁定与原文出处放在各章 steps 和 basis。配音无需逐句念出处。跨章不得复读连续两句或一条长句。sequence 的每个标签都要包含行动，两个可比较的概念不能画成操作顺序。
        每个 clock、split 的 value 都要逐字出现在某题的 question 中，用它问“此时应该怎么办”，不要捏造其他数字。保留原文语境，题目不能仅复述答案。有未满足前提就不能继续的规则时，单独练习该反例。把时限、未完成前提、例外责任和数量边界分成不同题。章节足够时逐项练习，不用角色名称记忆题凑数。
        教程至少出两道不同情境的单选题，只有一章时出一道。把题分配在相关章节，每章最多一道，没有题时省略 practice。每题只含 question、answer、choices、correct、focus。题干给具体条件，不透露正确选项。choices 是 2 至 4 个不同的简短行动（每项不超过 48 字），正确位置要有变化。选项写动作短语，不加末尾标点。干扰项是可能的误操作，不加新数字或假设。correct 是从 0 开始的整数下标。answer 的第一句必须是正确选项原文加句号，再解释理由、前提和例外。basis 标出可查证的原文小节或作者裁定。选项不要带序号或对错提示。
        input.deliveryCourse.requirePracticeFocus 为 true 时每题必须写 practice.focus。请从本章 narration 中逐字摘取能改变这道题判断的连续一至两句完整陈述句（含句末标点，共不超过 76 字）。它会在配音说到这里时成为视觉重点，答错时带学员回到这里。保留角色、否定、前提及例外，不单独摘结论。正确选项用 focus 中逐字出现的可执行动作短语。练习换个具体情境让学员判断，切勿把题干或备选项列表念给学员。每章先用一句话讲明图中动作（尽量将各标签和数值写在同一句），再用短句教最容易错的判断。不能把后续补充画成前一步的必然结果。
        给视频分镜。每章用两三个短句，让学员看到先后变化。第一句里的动作放在 scene，标签都在第一句。后面每个有动作的句子，请在本章的 shots 数组中各写一个不同画面。每项与 scene 同格式，另加从 1 开始的句号序号 sentence（第二句填 2，第三句填 3）。按 。！？!? 和换行分句，不能从邻句借标签。紧扣同一个问题，比如第一句交接，第二句演示条件不满足时的处理。第二句如为“材料不齐时，请作者补全。”，对应项写 {"sentence":2,"kind":"decision","labels":["材料不齐时","请作者补全"]}。不要照搬示例。只有一句话就省略 shots。仅一句解释没有合适动作就保留原句，不为凑镜头改写条件。解说必须贴合资料，切勿猜测。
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

    // A pair must cover one whole statement. Keyword order alone allows a
    // negation or a different condition between two individually valid labels.
    internal static int PairStart(string line, string[] names)
    {
        if (names.Length != 2 || names.Any(s => s.IndexOfAny(['，', ',', '。', '！', '!', '？', '?', '\n', '；', ';']) >= 0)) return -1;
        var match = Regex.Match(line, @"(?:^|[。！!？?\n；;])\s*(" + Regex.Escape(names[0]) + ")" + @"\s*[，,]\s*"
            + Regex.Escape(names[1]) + @"\s*(?:[。！!\n；;]|$)", RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(200));
        return match.Success ? match.Groups[1].Index : -1;
    }

    internal static string? PracticeFocus(JsonElement chapter)
    {
        if (!chapter.TryGetProperty("practice", out var p) || p.ValueKind != JsonValueKind.Object
            || !p.TryGetProperty("focus", out var focus) || focus.ValueKind != JsonValueKind.String
            || focus.GetString() is not { Length: > 0 and <= 76 } text || text.Trim() != text
            || text.Any(char.IsControl) || text.Any(c => c is '?' or '？')
            || text.Count(c => c is '。' or '！' or '!') > 2) return null;
        var line = chapter.GetProperty("narration").GetString()!;
        var at = line.IndexOf(text, StringComparison.Ordinal);
        if (at < 0 || !text.Any(char.IsLetterOrDigit)) return null;
        var before = line[..at].TrimEnd();
        var after = line[(at + text.Length)..].Trim();
        static bool End(char c) => c is '。' or '！' or '!';
        if (before.Length > 0 && !End(before[^1]) && before[^1] is not ('?' or '？')) return null;
        if (!End(text[^1]) && (after.Length != 0 || text.Count(End) > 1)) return null;
        return text;
    }

    // A positive label cut from a prohibition must not become a suggested
    // operation. Keep the wording of the clause when the relation is uncertain.
    private static bool Prohibited(string text, int start)
    {
        var prefix = text[..start];
        var clause = prefix[(prefix.LastIndexOfAny(['，', ',', '。', '；', ';', '！', '!', '？', '?', '\n']) + 1)..];
        return Regex.IsMatch(clause, @"禁止|不得|不能|不可|严禁|不要|不允许|不代表|不应|无需|不再|不准|避免|勿|并非|[不未没无非别]\s*$",
            RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(200));
    }

    // A transcript may explain the cost of a missing detail. Never reward
    // the action in the misconception just because its words occur verbatim.
    private static bool Misconception(string clause) =>
        Regex.IsMatch(clause, @"误以为|误认为|误当|错以为|误解为|误读成|误解是|误区是|错把|错当|是错的|是错误的|是误操作|是误解|是误读|是误区");

    private static bool Refuted(string sentence, int at)
    {
        var left = sentence[..at].LastIndexOfAny(['，', ',', '。', '；', ';', '！', '!', '？', '?', '\n']) + 1;
        var right = sentence.IndexOfAny(['，', ',', '。', '；', ';', '！', '!', '？', '?', '\n'], at);
        if (Misconception(sentence[left..(right < 0 ? sentence.Length : right)])) return true;
        return right >= 0 && Regex.IsMatch(sentence[(right + 1)..],
            @"^\s*(?:这|这个|这种|以上|上述|这样)(?:做法|说法|判断|理解|做)?(?:是误解|是错误|是错的|是误读|是误区|并不正确|不对|不正确)");
    }

    private static bool Correction(string[] labels) =>
        labels.Length == 2 && Misconception(labels[0]) && !Misconception(labels[1])
        && Regex.IsMatch(labels[1], @"^(其实|实际上?|正确(?:做法|说法|的是)|原文(?:写明|明确|允许|规定|说|是)|应当|应该).+");

    internal static int LabelStart(string line, string type, string[] labels)
    {
        if (type == "statement") return -1;
        if (type is "decision" or "risk") return PairStart(line, labels);
        if (type == "correction") return Correction(labels) ? PairStart(line, labels) : -1;
        if (type is "handoff" or "options")
        {
            if (type == "handoff" && labels.Length != 2) return -1;
            foreach (Match m in Regex.Matches(line, @"[^。！？!?\n；;]+", RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(200)))
            {
                var statement = m.Value;
                var from = statement.IndexOf(labels[0], StringComparison.Ordinal);
                if (from < 0 || Prohibited(statement, from) || Refuted(statement, from)) continue;
                var end = from + labels[0].Length;
                foreach (var label in labels.Skip(1))
                {
                    var pos = statement.IndexOf(label, end, StringComparison.Ordinal);
                    if (pos < 0 || Prohibited(statement, pos) || Refuted(statement, pos)) { end = -1; break; }
                    if (type == "handoff" && !Regex.IsMatch(statement[end..pos].TrimEnd(),
                        @"(?:交给|交到|移交|递给|转给|送给|发送至|发给|传给|传递给|转交|通知|告知|交由|交付给|提交给|交至)$"))
                    { end = -1; break; }
                    end = pos + label.Length;
                }
                if (end >= 0 && (type != "options" || Regex.IsMatch(statement[..end], @"选择|可选|任选|可以|或|也可|可用|可按|可读|可听|可看|可通过")))
                    return m.Index + from;
            }
            return -1;
        }
        var first = -1;
        var offset = 0;
        foreach (var label in labels)
        {
            var at = line.IndexOf(label, offset, StringComparison.Ordinal);
            if (at < 0 || Prohibited(line, at) || (type == "sequence" && Refuted(line, at))) return -1;
            if (first < 0) first = at;
            if (type == "sequence") offset = at + label.Length;
        }
        return first;
    }

    private static bool TeachesChoice(string focus, string choice, string answer)
    {
        var at = focus.IndexOf(choice, StringComparison.Ordinal);
        if (at < 0 || Prohibited(focus, at)) return false;
        if (Refuted(focus, at)) return false;
        var rest = answer.TrimStart()[choice.Length..].TrimStart();
        return rest.Length > 0 && rest[0] is '。' or '.' or '!' or '！';
    }

    private static DeliveryScene? Scene(JsonElement chapter, bool checkRelation = true)
    {
        if (!chapter.TryGetProperty("scene", out var scene)) return null;
        return ParseScene(chapter.GetProperty("narration").GetString()!, scene, checkRelation);
    }

    private static DeliveryScene? ParseScene(string line, JsonElement scene, bool checkRelation)
    {
        if (scene.ValueKind != JsonValueKind.Object
            || !scene.TryGetProperty("kind", out var kind) || kind.ValueKind != JsonValueKind.String
            || !Labels(scene, "labels", 3, 14, out var names) || names.Any(s => !line.Contains(s, StringComparison.Ordinal))) return null;
        var type = kind.GetString()!;
        var hasValue = scene.TryGetProperty("value", out var node);
        if (type is "decision" or "correction" or "extract" or "complete" or "handoff" or "sequence" or "options")
        {
            if (hasValue || ((type is "decision" or "correction" or "extract" or "complete") && names.Length != 2)) return null;
            if ((checkRelation || type is "decision" or "correction") && LabelStart(line, type, names) < 0)
                return new("statement", [], null);
            // Keep the historical file intact. Only change how the diagram
            // represents the complete pair, including in later shots.
            if (type == "decision" && Misconception(names[1])) type = "risk";
            return new(type, names, null);
        }
        if (!hasValue || node.ValueKind != JsonValueKind.String || node.GetString() is not { Length: > 0 and <= 5 } v) return null;
        if (type == "clock")
        {
            if (!TimeOnly.TryParseExact(v, "HH:mm", CultureInfo.InvariantCulture, DateTimeStyles.None, out _)) return null;
        }
        else if (type != "split" || v.StartsWith('0') || !int.TryParse(v, NumberStyles.None, CultureInfo.InvariantCulture, out var count)
            || count is < 2 or > 400) return null;
        if (!IncludesValue(line, v)) return null;
        if (checkRelation && LabelStart(line, type, names) < 0) return new("statement", [], null);
        return new(type, names, v);
    }

    // A sentence index selects approved narration; it is never a time or a
    // free-form text supplied to the encoder. Keep offsets through voice splits.
    internal static IEnumerable<(int Offset, string Text)> Sentences(string line)
    {
        int start = 0;
        for (int end = 1; end <= line.Length; end++)
        {
            if (end < line.Length && !"。！？!?\n".Contains(line[end - 1])) continue;
            if (!line.AsSpan(start, end - start).Trim().IsEmpty)
            {
                if (end < line.Length && line.AsSpan(end).Trim().IsEmpty) end = line.Length;
                yield return (start, line[start..end]);
                start = end;
            }
        }
    }

    private static bool Illustrations(JsonElement ch, out Dictionary<int, DeliveryScene> shots)
    {
        shots = [];
        if (!ch.TryGetProperty("shots", out var items)) return true;
        if (items.ValueKind != JsonValueKind.Array || items.GetArrayLength() > 5) return false;
        var parts = Sentences(ch.GetProperty("narration").GetString()!).ToArray();
        if (parts.Length == 0 || !ch.TryGetProperty("scene", out var primary)
            || ParseScene(parts[0].Text, primary, true) is not { Kind: not "statement" }) return false;
        int last = 1;
        foreach (var item in items.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object || !item.TryGetProperty("sentence", out var node)
                || node.ValueKind != JsonValueKind.Number || !node.TryGetInt32(out var n) || n <= last || n > parts.Length
                || ParseScene(parts[n - 1].Text, item, true) is not { Kind: not "statement" } scene) return false;
            shots.Add(n - 1, scene);
            last = n;
        }
        return true;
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

    internal static string? Problem(JsonElement course, bool creating = true, bool requireFocus = false)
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
            var scene = Scene(ch, checkRelation: requireFocus);
            if (scene == null) return $"第 {i} 章的分镜缺失或与讲稿不符，请用本章原句中的短语和数值。";
            if (creating && scene.Kind == "statement")
                return $"第 {i} 章分镜与讲稿的动作关系不符。decision 用“完整条件，完整行动。”，correction 用“有人误以为……，其实……。”。交接按实际传递方向写主动句，并列方式用明确可选的做法。不可省略否定、前提或例外。";
            if (creating)
            {
                if (!Illustrations(ch, out var shots))
                    return $"第 {i} 章请核对 shots。主图只用第一句。其余按句号分句，从第二句按序填 sentence，至多五项。每幅图只用本句的动作、条件和数值。";
                if (scene.Value != null) values.Add(scene.Value);
                foreach (var extra in shots.Values)
                    if (extra.Value != null) values.Add(extra.Value);
            }
            if (!ch.TryGetProperty("practice", out var p) || p.ValueKind == JsonValueKind.Null) continue;
            if (p.ValueKind != JsonValueKind.Object || !InformationDeliveryTemplates.IsText(p, "question", 300)
                || !InformationDeliveryTemplates.IsText(p, "answer", 800) || !Labels(p, "choices", 4, 48, out var choices)
                || !p.TryGetProperty("correct", out var correct) || correct.ValueKind != JsonValueKind.Number
                || !correct.TryGetInt32(out var index) || index < 0 || index >= choices.Length
                || !p.GetProperty("answer").GetString()!.TrimStart().StartsWith(choices[index], StringComparison.Ordinal))
                return $"第 {i} 章的选项或答案未对齐，请核对正确选项和依据。";
            if (creating && (requireFocus || p.TryGetProperty("focus", out _)) && PracticeFocus(ch) == null)
                return $"第 {i} 章的 practice.focus 要逐字引用本章讲稿中决定本题行动的一至两句完整陈述句，含句末标点，共不超过 76 字。";
            if (creating && requireFocus && !TeachesChoice(PracticeFocus(ch)!, choices[index], p.GetProperty("answer").GetString()!))
                return $"第 {i} 章的正确选项须为 practice.focus 原句中的操作，不能摘自禁令或已澄清的误解。answer 第一句请写正确选项原文加句号，再解释原因。";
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

    // Reuse only an exact, unique excerpt from the cited section of the
    // frozen source. Never use a generated citation alone as the original.
    private static DeliveryScene? WithExcerpt(DeliveryScene? scene, JsonElement chapter, DesignArtifactRun? snapshot)
    {
        if (snapshot == null || scene is not { Kind: "complete" or "extract" }
            || snapshot.DeliveryCorrections?.Count > 0 || !chapter.TryGetProperty("basis", out var basis)) return scene;
        var inputs = snapshot.KnowledgeReferences.Select(k => (Name: k.Title, k.Content))
            .Concat((snapshot.UploadedSources ?? []).Select(s => (Name: s.FileName, s.Content))).ToArray();
        var aliases = InformationDeliverySources.SourceNames(snapshot).ToDictionary(n => n.Position, n => n.Title);
        foreach (var source in basis.EnumerateArray())
        {
            var match = Regex.Match(source.GetString() ?? "",
                @"^《([^《》]+)》\s*[「“]?([^」”，,：:；]+)[」”]?\s*[，,：:；]\s*原句\s*[：:]?\s*[「“]([^」”\r\n]{4,10})[」”]");
            if (!match.Success) continue;
            var name = match.Groups[1].Value.Trim();
            var heading = match.Groups[2].Value.Trim();
            var quote = match.Groups[3].Value;
            var label = scene.Labels[1];
            var at = label.IndexOf(quote, StringComparison.Ordinal);
            if (at < 0 || Prohibited(label, at) || Refuted(label, at) || quote.Any(char.IsControl)) continue;
            var files = inputs.Where((item, i) => item.Name == name || aliases.GetValueOrDefault(i + 1) == name
                || Path.GetFileNameWithoutExtension(item.Name) == name).ToArray();
            if (files.Length != 1) continue;
            var text = files[0].Content;
            if (Regex.IsMatch(text, @"(?m)^ {0,3}(?:~~~|```)")) continue;
            var headings = Regex.Matches(text, @"(?m)^(#{1,6})[ \t]+([^\r\n]+)").ToArray();
            var sections = headings.Where(h => h.Groups[1].Length > 1 && h.Groups[2].Value.Trim() == heading).ToList();
            if (sections.Count != 1) continue;
            var start = sections[0].Index + sections[0].Length;
            var end = headings.FirstOrDefault(h => h.Index >= start)?.Index ?? text.Length;
            var body = text[start..end];
            var pos = body.IndexOf(quote, StringComparison.Ordinal);
            if (pos >= 0 && pos == body.LastIndexOf(quote, StringComparison.Ordinal)
                && !Prohibited(body, pos) && !Refuted(body, pos))
                return scene with { Excerpt = quote };
        }
        return scene;
    }

    internal static IReadOnlyList<InformationDeliveryChapter> Bind(JsonElement course, IReadOnlyList<InformationDeliveryChapter> chapters,
        DesignArtifactRun? snapshot = null)
    {
        if (Problem(course, creating: false) is { } reason) throw new InvalidOperationException(reason);
        return course.GetProperty("chapters").EnumerateArray()
            .Select((ch, i) => chapters[i] with
            {
                Scene = WithExcerpt(Scene(ch), ch, snapshot),
                Focus = PracticeFocus(ch),
                Shots = Illustrations(ch, out var shots)
                    ? shots.ToDictionary(x => x.Key, x => WithExcerpt(x.Value, ch, snapshot)!) : null,
            }).ToArray();
    }
}
