using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using AngleSharp.Html.Parser;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

public sealed record InformationDeliveryTemplateSection(string Title, string Purpose, string Example);

public sealed record InformationDeliveryTemplate(
    string Id,
    string Version,
    string Title,
    string UseWhen,
    string ExampleTitle,
    IReadOnlyList<InformationDeliveryTemplateSection> Sections)
{
    internal const string FocusMarker = "\n\n作者希望突出的重点\n";

    private const string CourseShape = """{"chapters":[{"title":"","narration":"","steps":[""],"basis":[""],"practice":{"question":"","answer":""}}],"openQuestions":[""],"appliedCorrections":[]}""";

    internal static string InteractiveInstructions(string input)
    {
        // Work only on the platform-generated part. Keep the author's words, including quoted schema examples.
        var at = input.IndexOf(FocusMarker, StringComparison.Ordinal);
        var instructions = at < 0 ? input : input[..at];
        return instructions.Replace("练习章先读题，留给学员判断，再说明答案和依据。", "讲解实际做法，练习题与解答留在独立的互动区。")
            .Replace("assets/delivery.json 的格式为 " + CourseShape + "。", "assets/delivery.json 采用互动课程格式，按下方分镜与练习约定填写。")
            + (at < 0 ? "" : input[at..]);
    }

    public string BuildInstructions(string? authorFocus)
    {
        var outline = string.Join('\n', Sections.Select(section => $"- {section.Title}：{section.Purpose}"));
        var instructions = $$"""
            按平台模板《{{Title}}》组织这次的资料。先给结论和下一步，再提供可定位的详情与原文依据。
            保留关键数字、适用范围、条件、例外、行动角色和作者确认的判断。引用必须指向实际使用的来源和位置。
            模板骨架规定要覆盖的内容。作者指定章数和顺序时按其安排，完成前逐章核对题目、讲稿和依据。
            遇到会改变执行结果的缺口或冲突，写清对应原文位置、可能改变的行动和需要作者决定的事。发生冲突时列出双方依据，不猜测答案。
            openQuestions 只列本次范围内会改变谁在何时、按什么条件采取什么行动或如何判断完成的问题。同一处缺口只问一次，把已知的独立问题一次列全。
            首稿提问前，先定位本次资料或作者明确给出的场景。若只有额外假设成立才需要提问，不要引入该场景，也不要替作者回答。保留原有条件、例外及真实冲突。
            区分已给的操作输入与需要作者决定的事。资料要求按总数判断、条件齐备时，直接讲清分支和每份上限。没有第二种计数依据时不追问统计口径，不另设计算方式。
            不影响当前行动的扩展细节不列为待答题，也不自行补写。已有补答能确定做法时直接采用，仍有关键歧义时只追问剩余部分。
            原文明示多种做法都允许时，保留各选项及条件。除非另有强制限制，不得追问由谁选择、选哪种、如何审批，不能补设限制。区分总量与每份上限。适用于所有分组的上限独立成句、放在分支前，每个必须拆分的分支也写明上限与出处。只适用于某一分支的条件留在该分支。
            已裁定的冲突，在网页开头和对应章节先写生效条件、例外和对应行动，再引用原文。引用旧要求时就地标明已被哪一条裁定替代，不把互斥要求平铺为当前指令。
            让读者直接跳到任何一张来源卡也能判断是否适用。保留出处与原话，并在同一卡片标明已失效的要求及替代裁定。无法在卡片中解释清楚时，只列原文标题和小节，链接回对应的裁定说明。
            教学顺序可以引导读者先看什么。只有原文或补答明确要求的先后关系，才可以写成“必须先做”“只有做完才能开始”等前置条件。原文未指定责任人时，提问也不能暗示多人共同负责。
            逐项核对数量条件。用原文的比较关系说明两侧和等号，不能擅自补上等号或另选相邻数字举例。
            不添加资料没有的适用范围、审查要求、统计方式或步骤。每章包括练习章都要写明具体行动，steps 和 basis 不得为空。
            实际落实补答后，把回执 ID 按顺序写入 appliedCorrections，只填字符串，不填对象，无补答时为 []。正文、讲稿和依据直接说明作者裁定与来源，不展示内部编号、制作过程或修改记录。
            平台模板规定结构，业务事实只能来自本次资料和作者裁定。编辑指令不属于来源，不写入成品。凡标为作者裁定的结论都要逐条对照实际补答，未经作者确认不得归给作者。清单和练习中若一条来自原文、另一条来自补答，分别写明依据。共同归纳的规则用“生效规则”作标题，不能把整行都署为作者裁定。
            尽早在工作区生成 index.html 和 assets/delivery.json。先写入课程初稿和待裁定问题，便于作者在运行中查看。
            收到作者裁定后更新这两个实际文件，并移除已解决的问题。保留未解决事项和其来源。
            assets/delivery.json 的格式为 {{CourseShape}}。
            用 UTF-8 保存课程文件，大小不超过 24000 字节。安排 1 至 12 章，每章标题不超过 100 字、讲解不超过 1600 字。
            steps 和 basis 各列 1 至 12 项，每项不超过 800 字。待裁定问题最多 12 条，每条不超过 800 字。练习题不超过 300 字，参考答案不超过 800 字。
            每章讲稿用短句讲全该章的条件、行动、例外和关键出处，单独听讲也能执行。basis 写可定位的资料名与段落或作者裁定。至少一章用原文条件提问并给出有依据的答案。练习优先问角色、行动和未满足条件时的处理。openQuestions 只有在关键问题均得到裁定时才为空数组。
            讲稿会直接配音。练习章先读题，留给学员判断，再说明答案和依据。每题只问一个可执行的判断，答案说清谁做什么、有什么例外。问时限要答具体时间，问先后顺序要答前置条件。不要朗读出题限制、制作说明或自查过程。
            讲稿提及来源时优先使用原文标题和小节，避免朗读文件扩展名。原始文件名如需用于定位，放入书面依据。没有标题时不编造标题。
            网页使用内联样式和原生 HTML 元素，不加载第三方资源，不把资料原文文件直接打入网页包。

            文章骨架
            {{outline}}
            """;
        return string.IsNullOrWhiteSpace(authorFocus)
            ? instructions
            : instructions + FocusMarker + authorFocus.Trim();
    }
}

// 只约束专门教练习的章节。普通讲解也可附练习，不能因此把讲解替换为问答。
internal sealed record SpokenPractice(IReadOnlyList<string> Titles, string Bridge)
{
    private static readonly SpokenPractice Format = new(
        Array.AsReadOnly(new[] { "练习与原文", "练习和依据", "练习与依据", "练习" }), "请先想一想。参考答案是，");

    internal static SpokenPractice? For(DesignArtifactRun run) =>
        !run.DeliveryInteractiveLesson && run.DeliverySpokenPractice && run.DeliverySessionContainers && run.DeliveryTemplateId == "team-tutorial"
            && run.DeliveryMediaFormats is { Count: > 0 } ? Format : null;

    private bool Dedicated(JsonElement chapter) =>
        Titles.Contains(string.Concat(chapter.GetProperty("title").GetString()!
            .Normalize(System.Text.NormalizationForm.FormKC).Where(c => !char.IsWhiteSpace(c))), StringComparer.Ordinal);

    private static bool Complete(JsonElement chapter, out JsonElement practice) =>
        chapter.TryGetProperty("practice", out practice) && practice.ValueKind == JsonValueKind.Object
            && InformationDeliveryTemplates.IsText(practice, "question", 300)
            && InformationDeliveryTemplates.IsText(practice, "answer", 800);

    internal string? PracticeHash(JsonElement course)
    {
        var items = new List<string[]>();
        foreach (var chapter in course.GetProperty("chapters").EnumerateArray().Where(Dedicated))
        {
            if (!Complete(chapter, out var practice)) return null;
            items.Add([chapter.GetProperty("title").GetString()!, practice.GetProperty("question").GetString()!,
                practice.GetProperty("answer").GetString()!]);
        }
        return items.Count == 0 ? null
            : Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(items)));
    }

    internal string? Problem(JsonElement course, string? expectedHash)
    {
        if (expectedHash != null && PracticeHash(course) != expectedHash)
            return "同轮修订讲稿时改变了练习题或答案，请恢复原题解后再核对讲稿。";
        var index = 0;
        foreach (var chapter in course.GetProperty("chapters").EnumerateArray())
        {
            index++;
            if (!Dedicated(chapter)) continue;
            if (!Complete(chapter, out var practice))
                return $"第 {index} 章是练习章，请补齐有依据的题目与参考答案。";
            var question = practice.GetProperty("question").GetString()!.Trim();
            var answer = practice.GetProperty("answer").GetString()!.Trim();
            if (chapter.GetProperty("narration").GetString()?.Trim() != question + Bridge + answer)
                return $"第 {index} 章练习讲稿需要先读原题，留出思考提示，再读完整参考答案。";
        }
        return null;
    }
}

public static class InformationDeliveryTemplates
{
    public const string CoursePath = "assets/delivery.json";

    public static bool IsDraftTextPath(string path) => path == CoursePath;

    public static void EnsureReadyCourse(ParsedDesignWorkspaceResult result)
        => _ = ReadReadyCourse(result);

    public static IReadOnlyList<InformationDeliveryChapter> ReadReadyCourse(ParsedDesignWorkspaceResult result, bool interactive = false,
        DesignArtifactRun? snapshot = null)
    {
        using var json = ReadCourse(result);
        var course = json.RootElement;
        if (ReadQuestions(course).GetArrayLength() != 0)
            throw new InvalidOperationException("课程仍有待作者裁定的问题");
        var chapters = ReadChapters(course, requirePractice: true);
        return interactive ? DeliveryLesson.Bind(course, chapters, snapshot) : chapters;
    }

    internal static string? OutlineProblem(ParsedDesignWorkspaceResult result, DesignArtifactRun run, JsonElement? course = null)
    {
        var revision = run.DeliverySessionContainers ? run.DeliveryTurnRevision : run.DeliveryAppliedRevision;
        var plan = InformationDeliveryOutline.From(run, revision);
        var practice = SpokenPractice.For(run);
        if (plan == null && practice == null && !run.DeliveryInteractiveLesson) return null;
        using var json = course.HasValue ? null : ReadCourse(result);
        var content = course ?? json!.RootElement;
        var expected = run.DeliveryOutlineRepair?.TurnRevision == revision ? run.DeliveryOutlineRepair.PracticeHash : null;
        return plan?.Problem(content, result.IndexHtml) ?? practice?.Problem(content, expected)
            ?? (run.DeliveryInteractiveLesson ? DeliveryLesson.Problem(content, requireFocus: run.DeliveryPracticeFocus) : null);
    }

    // 只修配音时，输入已核实的题解不能随讲稿一起缩短。新补答及未通过来源校验的题解不锁定。
    internal static string? RetainPracticeForRepair(ParsedDesignWorkspaceResult result, DesignArtifactRun run)
    {
        if (SpokenPractice.For(run) is not { } practice || run.DeliveryTurnRevision != run.DeliveryCorrectionRevision
            || EditorialProblem(result, run, skipSpeech: true) != null) return null;
        using var json = ReadCourse(result);
        return practice.PracticeHash(json.RootElement);
    }

    internal static bool ValidateSessionCourse(ParsedDesignWorkspaceResult result, IReadOnlyList<string> correctionIds, bool unresolvedBoundary = false)
    {
        using var json = ReadCourse(result);
        var course = json.RootElement;
        var pending = ReadQuestions(course).GetArrayLength() > 0 || unresolvedBoundary;
        _ = ReadChapters(course, requirePractice: !pending);
        if ((correctionIds.Count != 0 || course.TryGetProperty("appliedCorrections", out _))
            && (!course.TryGetProperty("appliedCorrections", out var applied) || applied.ValueKind != JsonValueKind.Array
                || applied.GetArrayLength() != correctionIds.Count
                || !applied.EnumerateArray().Select(item => item.ValueKind == JsonValueKind.String ? item.GetString() : null)
                    .SequenceEqual(correctionIds, StringComparer.Ordinal)))
            throw new DeliveryCourseRejection("delivery_receipt_mismatch");
        return pending;
    }

    // Lists may be visible to users who cannot read the sources. Identify the edition without disclosing a source title.
    // 仅在复核来源、权限及作者确认的结果包之后读取成品标题。列表继续使用中性标题，
    // 避免将原文件名或敏感正文暴露给无权查看原文快照的成员。
    internal static string ConfirmedDeliveryTitle(string html, DesignArtifactRun run)
    {
        var parser = new HtmlParser(new HtmlParserOptions { IsScripting = false });
        using var document = parser.ParseDocument(html);
        return new[] { document.Title, document.Body?.QuerySelector("h1")?.TextContent, run.Title }
            .Select(t => t?.Trim())
            .FirstOrDefault(t => !string.IsNullOrWhiteSpace(t)
                && !t.Contains("/workspace/", StringComparison.OrdinalIgnoreCase)
                && !(run.DeliveryCorrections ?? []).Any(c => !string.IsNullOrEmpty(c.Id)
                    && t.Contains(c.Id, StringComparison.OrdinalIgnoreCase))) ?? "信息传递";
    }

    // Check the rendered material, not receipt IDs. Resumed workspaces can contain notes
    // from an older prompt, so verify those against the sources and this turn's replies too.
    internal static string? EditorialProblem(ParsedDesignWorkspaceResult result, DesignArtifactRun run, bool skipSpeech = false)
    {
        static string Compact(string s) => string.Concat(s.Where(c => !char.IsWhiteSpace(c) && c is not ('*' or '_' or '`')));
        static IEnumerable<string> Strings(JsonElement node)
        {
            if (node.ValueKind == JsonValueKind.String) yield return node.GetString()!;
            else if (node.ValueKind == JsonValueKind.Array)
                foreach (var item in node.EnumerateArray())
                    foreach (var word in Strings(item)) yield return word;
            else if (node.ValueKind == JsonValueKind.Object)
                foreach (var field in node.EnumerateObject())
                    foreach (var word in Strings(field.Value)) yield return word;
        }

        using var json = ReadCourse(result);
        var outlineProblem = skipSpeech
            ? InformationDeliveryOutline.From(run, run.DeliveryTurnRevision)?.Problem(json.RootElement, result.IndexHtml)
            : OutlineProblem(result, run, json.RootElement);
        if (outlineProblem != null) return outlineProblem;
        var readerText = HostedSiteRevisionRules.ExtractVisibleText(result.IndexHtml) + "。" +
            string.Join("。", Strings(json.RootElement.GetProperty("chapters")));
        // Recovered drafts may predate runtime checks. Check the actual title before any fallback,
        // as well as visible text split across inline tags. Keep valid URLs to original documents.
        static bool HasWorkingLocation(string text)
        {
            const RegexOptions options = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;
            var timeout = TimeSpan.FromSeconds(1);
            var plain = Regex.Replace(text, @"https?://[^\s<>""'“”‘’（）【】。；，、)]+", " ", options, timeout);
            return Regex.IsMatch(plain,
                @"(?<![a-z0-9_./-])(?:/workspace/(?:knowledge|brief|current|assets)/|(?:\./)?(?:knowledge|知识)/" +
                @"(?:author-corrections\.md|(?:upload-)?\d{2}-(?:[0-9a-f]{16,}/source\.[a-z0-9]{1,10}|[a-z0-9._-]+\.md))(?![a-z0-9_/-]|\.[a-z0-9]))",
                options, timeout);
        }
        if (HasWorkingLocation(readerText) || HasWorkingLocation(System.Net.WebUtility.HtmlDecode(result.IndexHtml)))
            return "发现工作区路径。请在网页和教程中用原文标题、小节或作者裁定标明出处。";
        if (run.DeliverySessionContainers && InformationDeliverySources.DuplicateSource(run, json.RootElement, readerText, result.IndexHtml))
            return "请核对来源，文档名与正文标题属于同一份资料。保留一个署名和相关小节，不要重复列为两份依据。";
        var visible = Compact(ConfirmedDeliveryTitle(result.IndexHtml, run) + "。" + readerText);
        var revision = run.DeliverySessionContainers ? run.DeliveryTurnRevision : run.DeliveryAppliedRevision;
        var replies = (run.DeliveryCorrections ?? []).Where(m => m.Revision <= revision)
            .OrderByDescending(m => m.Revision).Select(m => Compact(m.Text)).ToArray();
        if (run.DeliveryTemplateId != null && InformationDeliverySources.Problem(
            run, replies, json.RootElement.GetProperty("chapters"), result.IndexHtml) is { } issue)
            return issue;
        if (run.DeliveryTemplateId != null && UnsupportedExercises(json.RootElement, run,
            (run.DeliveryCorrections ?? []).Where(c => c.Revision <= revision)).Any())
            return "练习题或答案里的数量在原文和本轮作者裁定中找不到。请按原文的条件重新出题，核对后再归档。";
        string[] notes =
        [
            "角色数量不代表人数", "时限只约束原文指定的动作", "只保留原文与裁定直接支持的要求和算例",
            "不得把相邻步骤并入同一时限", "不要根据角色推测人数", "编辑指令不属于来源",
            "平台模板规定结构", "未指定负责人时不推断", "不得另造计数或边界算例",
        ];
        foreach (var note in notes)
        {
            if (!visible.Contains(note, StringComparison.Ordinal)) continue;
            var reply = replies.FirstOrDefault(r => r.Contains(note, StringComparison.Ordinal));
            if (reply != null)
            {
                var index = reply.IndexOf(note, StringComparison.Ordinal);
                if (!Regex.IsMatch(reply[..index], """(?:删除|去掉|撤回|不要写|勿写|不能引用|取消)[‘“"'「『:：]*$""")
                    && !Regex.IsMatch(reply[(index + note.Length)..], """^[’”"'」』,，。:：]*(?:并非|不是|不属于)(?:我的|作者的?)?裁定"""))
                    continue;
            }
            else if (!Regex.IsMatch(visible, """作者裁定[:：—–‘“"'「『-]*""" + Regex.Escape(note))
                && run.KnowledgeReferences.Select(k => k.Content).Concat((run.UploadedSources ?? []).Select(u => u.Content))
                    .Any(source => Compact(source ?? "").Contains(note, StringComparison.Ordinal))) continue;
            return $"成品将编辑提示“{note}”写进了正文或依据。请保留原始资料和补答，修订后再确认归档。";
        }
        return null;
    }

    // A checkpoint is immutable. The workspace receives an editable copy. A model
    // exercise in that copy must not become a new source for the next author turn.
    internal static DesignWorkspaceFile PreparePracticeForRevision(DesignWorkspaceFile file, DesignArtifactRun run,
        IReadOnlyList<InformationDeliveryCorrection> replies)
    {
        if (file.Path != "current/" + CoursePath) return file;
        var bytes = Convert.FromBase64String(file.ContentBase64);
        using var json = JsonDocument.Parse(bytes);
        var ungrounded = UnsupportedExercises(json.RootElement, run, replies).ToArray();
        if (ungrounded.Length == 0) return file;

        var working = JsonNode.Parse(bytes)!;
        var chapters = working["chapters"]!.AsArray();
        foreach (var index in ungrounded)
            chapters[index]!.AsObject().Remove("practice");
        var copy = JsonSerializer.SerializeToUtf8Bytes(working, new JsonSerializerOptions
        {
            Encoder = System.Text.Encodings.Web.JavaScriptEncoder.Create(System.Text.Unicode.UnicodeRanges.All),
        });
        return DesignArtifactWorkspaceContract.ToFile(file.Path, file.MediaType, copy);
    }

    private static HashSet<string> PracticeEvidence(DesignArtifactRun run,
        IEnumerable<InformationDeliveryCorrection> replies)
    {
        var sources = run.KnowledgeReferences.Select(k => k.Content)
            .Concat((run.UploadedSources ?? []).Select(u => u.Content))
            .Select(HostedSiteEditRunWorker.EvidenceOf);
        var supported = HostedSiteRevisionRules.MeasuredValues(string.Join('\n', sources));
        // A request to remove a practice question may quote real source values as
        // well as invented examples. Only withdraw evidence supplied in replies.
        var confirmed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var reply in replies.OrderBy(c => c.Revision))
        {
            // The question mark in a quoted exercise belongs to the exercise,
            // not the author's instruction to remove it.
            foreach (var sentence in Regex.Split(reply.Text, @"(?<=[\r\n。！？!?；;])(?![’”」』])"))
            {
                if (Regex.IsMatch(sentence, @"[？?]$|^\s*(?:请问|能否|是否|可否)|(?:有依据吗|可以吗|对吗)\s*$")) continue;
                foreach (var clause in sentence.Split('，'))
                {
                    var values = HostedSiteRevisionRules.MeasuredValues(clause);
                    if (values.Count == 0) continue;
                    if (WithdrawsExample(clause))
                        confirmed.ExceptWith(values);
                    else
                        confirmed.UnionWith(values);
                }
            }
        }
        supported.UnionWith(confirmed);
        return supported;
    }

    private static bool WithdrawsExample(string clause) =>
        Regex.IsMatch(clause,
            @"(?<!不要)(?<![勿不])(?:撤回|删掉|去掉|删去|删除|移除)" +
            @"|(?:不要|不可|不应|不得|不能|请勿|勿)(?:再)?(?:使用|采用|引用|写入|出现|保留|用)(?=[^\d]*\d)" +
            @"|(?:不是|并非|不属于)(?:我|作者)的?(?:裁定|例子|要求)" +
            @"|(?:算例|举例|例子|示例)(?:有误|无效|作废|没有依据)");

    private static IEnumerable<int> UnsupportedExercises(JsonElement course, DesignArtifactRun run,
        IEnumerable<InformationDeliveryCorrection> replies)
    {
        HashSet<string>? supported = null;
        var index = -1;
        foreach (var chapter in course.GetProperty("chapters").EnumerateArray())
        {
            index++;
            if (!chapter.TryGetProperty("practice", out var practice) || practice.ValueKind != JsonValueKind.Object)
                continue;
            var parts = practice.EnumerateObject()
                .Where(p => p.Name is "question" or "answer" && p.Value.ValueKind == JsonValueKind.String)
                .Select(p => p.Value.GetString()!);
            if (run.DeliveryInteractiveLesson && practice.TryGetProperty("choices", out var options) && options.ValueKind == JsonValueKind.Array)
                parts = parts.Concat(options.EnumerateArray().Where(v => v.ValueKind == JsonValueKind.String).Select(v => v.GetString()!));
            var quantities = HostedSiteRevisionRules.MeasuredValues(string.Join('\n', parts));
            if (quantities.Count == 0) continue;
            supported ??= PracticeEvidence(run, replies);
            if (!quantities.IsSubsetOf(supported)) yield return index;
        }
    }

    private static JsonDocument ReadCourse(ParsedDesignWorkspaceResult result)
    {
        var file = result.Files.SingleOrDefault(item => item.Path == CoursePath);
        if (file == null) throw new DeliveryCourseRejection("delivery_course_missing");
        if (file.Size > 24_000) throw new DeliveryCourseRejection("delivery_course_too_large");
        try { return JsonDocument.Parse(Convert.FromBase64String(file.ContentBase64)); }
        catch (JsonException) { throw new DeliveryCourseRejection("delivery_course_json_invalid"); }
    }

    private static JsonElement ReadQuestions(JsonElement course)
    {
        if (course.ValueKind != JsonValueKind.Object
            || !course.TryGetProperty("openQuestions", out var questions)
            || questions.ValueKind != JsonValueKind.Array || questions.GetArrayLength() > 12
            || questions.EnumerateArray().Any(item => item.ValueKind != JsonValueKind.String
                || string.IsNullOrWhiteSpace(item.GetString()) || item.GetString()!.Length > 800))
            throw new DeliveryCourseRejection("delivery_questions_invalid");
        return questions;
    }

    private static IReadOnlyList<InformationDeliveryChapter> ReadChapters(JsonElement course, bool requirePractice)
    {
        if (!course.TryGetProperty("chapters", out var chapters) || chapters.ValueKind != JsonValueKind.Array
            || chapters.GetArrayLength() is < 1 or > 12)
            throw new DeliveryCourseRejection("delivery_chapters_invalid");
        var ready = new List<InformationDeliveryChapter>();
        var hasPractice = false;
        foreach (var chapter in chapters.EnumerateArray())
        {
            if (chapter.ValueKind != JsonValueKind.Object
                || !IsText(chapter, "title", 100) || !IsText(chapter, "narration", 1600)
                || !IsTextList(chapter, "steps") || !IsTextList(chapter, "basis"))
                throw new DeliveryCourseRejection("delivery_chapter_invalid");
            if (chapter.TryGetProperty("practice", out var practice) && practice.ValueKind == JsonValueKind.Object
                && IsText(practice, "question", 300) && IsText(practice, "answer", 800))
                hasPractice = true;
            ready.Add(new InformationDeliveryChapter(
                chapter.GetProperty("title").GetString()!, chapter.GetProperty("narration").GetString()!,
                chapter.GetProperty("steps").EnumerateArray().Select(item => item.GetString()!).ToArray()));
        }
        if (requirePractice && !hasPractice)
            throw new DeliveryCourseRejection("delivery_practice_missing");
        return ready;
    }

    internal static bool IsText(JsonElement parent, string key, int maxLength) =>
        parent.TryGetProperty(key, out var text) && text.ValueKind == JsonValueKind.String
        && text.GetString() is { Length: > 0 } value && value.Length <= maxLength && !string.IsNullOrWhiteSpace(value);

    private static bool IsTextList(JsonElement parent, string key) =>
        parent.TryGetProperty(key, out var list) && list.ValueKind == JsonValueKind.Array
        && list.GetArrayLength() is >= 1 and <= 12
        && list.EnumerateArray().All(item => item.ValueKind == JsonValueKind.String
            && item.GetString() is { Length: <= 800 } value && !string.IsNullOrWhiteSpace(value));

    public static IReadOnlyList<InformationDeliveryTemplate> All { get; } = Array.AsReadOnly(new[]
    {
        new InformationDeliveryTemplate(
            "team-tutorial", "1", "团队操作教程", "让同事第一次使用就能照着做、判断做得对不对。",
            "示例 · 会后录音归档",
            Array.AsReadOnly(new[]
            {
                new InformationDeliveryTemplateSection("先做什么", "一句话说明目标、适用对象和执行前提。",
                    "主持人在本部门会议结束后归档录音。开始前先向参会者确认录音可在本部门查阅。"),
                new InformationDeliveryTemplateSection("条件与例外", "列出会改变步骤的范围、分支和确认责任。",
                    "包含访客发言时，先请访客确认可见范围。若无法取得确认，暂缓归档该段并通知主持人。"),
                new InformationDeliveryTemplateSection("跟着做", "按顺序写明每一步由谁做、怎么做、怎样确认完成。",
                    "主持人上传允许归档的片段，填写会议日期。值班同事用接收者账号打开文件，核对音轨可播放。"),
                new InformationDeliveryTemplateSection("练习与原文", "用一个边界案例检验理解，并指向原文片段或作者裁定。",
                    "有访客发言但未获得确认，先暂停该段。示例依据为《会后归档约定》第 2 条「访客发言」。"),
            })),
        new InformationDeliveryTemplate(
            "decision-brief", "1", "决策与行动简报", "让同事快速知道已决事项、行动人和仍需核对的问题。",
            "示例 · 每周值班交接",
            Array.AsReadOnly(new[]
            {
                new InformationDeliveryTemplateSection("结论与范围", "先写已确认的决定和适用范围。",
                    "从下周开始，周一上午在部门知识库更新交接。该安排适用于工作日值班。"),
                new InformationDeliveryTemplateSection("谁做什么", "列出行动人、完成条件和时间。",
                    "当周值班人更新待处理事项，接班人在周一 10:00 前确认能打开清单。"),
                new InformationDeliveryTemplateSection("例外和待确认事项", "说明例外、替代动作和未决问题由谁裁定。",
                    "节假日顺延至首个工作日。临时跨组借调由当周负责人确认交接人。"),
                new InformationDeliveryTemplateSection("原文与版本", "列出决定出处和变更记录，可回到原文。",
                    "示例依据为《值班交接周会纪要》第 1、2 项。跨组借调由本次纪要补充。"),
            })),
    });

    public static InformationDeliveryTemplate? Find(string? id, string? version) =>
        All.SingleOrDefault(template => template.Id == id && template.Version == version);
}

public sealed record InformationDeliveryChapter(string Title, string Narration, IReadOnlyList<string> Steps)
{
    internal DeliveryScene? Scene { get; init; }
    internal string? Focus { get; init; }
    internal IReadOnlyDictionary<int, DeliveryScene>? Shots { get; init; }
}
