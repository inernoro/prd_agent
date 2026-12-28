using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using System.Text;
using System.Text.Json;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class InformationDeliveryTemplateTests
{
    private const string TaskQuestion = "归档条目恰好 200 条，且归档任务在首次提交当天 16:00 整仍未关闭时，各角色应采取什么动作？";
    private const string TaskAnswer = "执行人必须分包，并确保每包少于 200 条，然后逐包提交。审核人逐包明确确认，还须明确批准超时并记录原因。全部归档包均获确认后，执行人关闭归档任务。";
    private const string TaskSpeech = TaskQuestion + "请先想一想。参考答案是，" + TaskAnswer;

    private static ParsedDesignWorkspaceResult Spoken(string narration, string title = "练习和依据", bool complete = true,
        string answer = TaskAnswer)
        => Course(JsonSerializer.Serialize(new
        {
            chapters = new[] { new { title, narration, steps = new[] { "逐包提交" }, basis = new[] { "操作说明" },
                practice = complete ? new { question = TaskQuestion, answer } : null } },
            openQuestions = Array.Empty<string>()
        }));

    [Theory]
    [InlineData("练习按原始条件和作者裁定判断，不补造数量。先判断归档条目数量，再组织归档包并逐包提交。审核人逐包明确确认。全部归档包均获确认后，执行人关闭归档任务。现行关闭时限是首次提交当天 16:00 前；16:00 整也算超时。")]
    [InlineData(TaskQuestion)]
    [InlineData(TaskAnswer + TaskQuestion)]
    [InlineData(TaskQuestion + "请先想一想。参考答案是，超时后自动通过。")]
    [InlineData("不要补造数量。" + TaskSpeech)]
    public void ListenOnlyRequiresTheSameExerciseAndCompleteAnswerBeforeMedia(string speech)
    {
        var run = SpokenRun();
        var problem = InformationDeliveryTemplates.OutlineProblem(Spoken(speech), run);
        Assert.Contains("练习", problem ?? "");
        Assert.DoesNotContain("归档", problem);
        Assert.Equal(problem, InformationDeliveryTemplates.EditorialProblem(Spoken(speech), run));
    }

    private static DesignArtifactRun SpokenRun()
    {
        var run = Planned(null);
        run.DeliveryMediaFormats = ["audio", "video"];
        run.DeliverySpokenPractice = true;
        return run;
    }

    [Fact]
    public void RepairOnlyChangesSpeechAndNewDecisionsCanChangeTheExercise()
    {
        var run = SpokenRun();
        var old = Spoken("这是一段漏题的讲稿。");
        Assert.Null(InformationDeliveryTemplates.RetainPracticeForRepair(old, run));
        run.KnowledgeReferences = [new() { Title = "操作说明", Content = TaskQuestion + TaskAnswer }];
        Assert.Contains("练习", InformationDeliveryTemplates.OutlineProblem(Spoken("漏题。", "练习 和　依据"), run));
        Assert.Null(InformationDeliveryTemplates.RetainPracticeForRepair(Spoken("漏题。", complete: false), run));
        var original = InformationDeliveryTemplates.RetainPracticeForRepair(old, run);
        Assert.NotNull(original);
        run.DeliveryOutlineRepair = new("first", 0, DateTime.UtcNow, DateTime.UtcNow.AddMinutes(5), "demo")
        {
            PracticeHash = original
        };
        var shorter = Spoken(TaskQuestion + "请先想一想。参考答案是，执行人必须分包。", answer: "执行人必须分包。");
        Assert.Contains("改变", InformationDeliveryTemplates.OutlineProblem(shorter, run));
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Spoken(TaskSpeech), run));
        Assert.Contains("改变", InformationDeliveryTemplates.OutlineProblem(Spoken(TaskSpeech, "其他"), run));
        run.DeliveryTurnRevision = run.DeliveryCorrectionRevision = 1;
        run.DeliveryCorrections = [new("later", 1, "以最后答复为准。", DateTime.UtcNow)];
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(shorter, run));
    }

    [Fact]
    public void PracticeOnlyChangesNewMediaBriefsAndLeavesTheSavedCourseAndOtherChaptersAlone()
    {
        var run = SpokenRun();
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Spoken(TaskSpeech), run));
        Assert.NotNull(InformationDeliveryTemplates.OutlineProblem(Spoken(TaskSpeech, "练习与原文", false), run));
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Spoken("先了解练习场地。", "练习场地"), run));
        var old = Planned(null);
        old.DeliveryMediaFormats = ["video"];
        var before = DesignArtifactWorkspaceContract.BuildInputPackage(old, null);
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Spoken("保留旧稿。"), old));
        var after = DesignArtifactWorkspaceContract.BuildInputPackage(run, null);
        Assert.NotEqual(before.BaseRevision, after.BaseRevision);
        using var task = JsonDocument.Parse(Convert.FromBase64String(after.Files.Single(f => f.Path == "brief/task.json").ContentBase64));
        var input = task.RootElement.GetProperty("input");
        var spec = input.GetProperty("deliveryCourse").GetProperty("spokenPractice");
        Assert.Contains("spokenPractice.bridge", DesignArtifactPromptBuilder.BuildRemoteEnvelope(run));
        Assert.Contains("练习和依据", spec.GetProperty("titles").EnumerateArray().Select(s => s.GetString()));
        Assert.Equal(TaskSpeech, TaskQuestion + spec.GetProperty("bridge").GetString() + TaskAnswer);
        Assert.Contains("practice.question", input.GetProperty("userSupplied").GetProperty("instruction").GetString());
        run.DeliveryMediaFormats = [];
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Spoken("纯图文。"), run));
    }

    [Theory]
    [InlineData(DesignReviewModes.Light, true, true, true, DesignReviewModes.Off)]
    [InlineData(DesignReviewModes.Light, true, true, false, DesignReviewModes.Light)]
    [InlineData(DesignReviewModes.Light, false, true, true, DesignReviewModes.Light)]
    [InlineData(DesignReviewModes.Light, true, false, true, DesignReviewModes.Light)]
    [InlineData(DesignReviewModes.Strict, true, true, true, DesignReviewModes.Strict)]
    [InlineData(DesignReviewModes.Off, true, true, true, DesignReviewModes.Off)]
    public void OnlyMandatoryDecisionDraftDefersDefaultVisualPass(
        string mode, bool session, bool delivery, bool gap, string expected)
    {
        const string source = "少于 200 条可单包提交。超过 200 条需分包。";
        var direction = new DesignArtifactDesignDirection
        {
            StyleId = "editorial", StyleName = "编辑刊物", DesignSystemId = "editorial",
            ReviewMode = mode, ReviewPrompt = "检查手机阅读顺序", BrandColors = ["#123456"],
        };
        var original = direction.PromptFingerprint = DesignGenerationSettingsService.Fingerprint(direction);
        var run = new DesignArtifactRun
        {
            Id = "author-first", UserId = "author", Operation = DesignArtifactOperations.Generate,
            DeliveryTemplateId = delivery ? "team-tutorial" : null, DeliverySessionContainers = session,
            DesignDirection = direction, Instruction = "保留条件和例外",
            UploadedSources = [new() { FileName = "操作说明.md", Content = gap ? source : source + "恰好 200 条也要分包。" }],
            KnowledgeReferences = [new() { Title = "审核规则", Content = "逐包确认。" }],
        };
        (JsonElement Brief, string Revision) Package()
        {
            var package = DesignArtifactWorkspaceContract.BuildInputPackage(run, null);
            var task = package.Files.Single(f => f.Path == "brief/task.json");
            using var json = JsonDocument.Parse(Convert.FromBase64String(task.ContentBase64));
            return (json.RootElement.Clone(), package.BaseRevision);
        }
        var (draft, revision) = Package();
        var sent = draft.GetProperty("designDirection");
        Assert.Equal(expected, sent.GetProperty("reviewMode").GetString());
        Assert.Equal("检查手机阅读顺序", sent.GetProperty("prompts").GetProperty("review").GetString());
        Assert.True(draft.GetProperty("qualityContract").GetProperty("finalReviewRequired").GetBoolean());
        Assert.Equal(mode, direction.ReviewMode);
        Assert.Equal(original, direction.PromptFingerprint);
        Assert.Equal(revision, Package().Revision);
        if (expected == mode)
        {
            Assert.Equal(original, sent.GetProperty("promptFingerprint").GetString());
            return;
        }

        var input = draft.GetProperty("input");
        var instructions = input.GetProperty("userSupplied").GetProperty("instruction").GetString();
        Assert.Contains("待答草稿", instructions);
        Assert.Contains(DeliveryCourseContract.CheckCommand, instructions);
        Assert.Single(input.GetProperty("pendingBoundaries").EnumerateArray());
        Assert.NotEqual(original, sent.GetProperty("promptFingerprint").GetString());
        // 除本轮自查强度外输入相同，版本必须绑定实际发给 OpenDesign 的指纹。
        direction.ReviewMode = DesignReviewModes.Off;
        direction.PromptFingerprint = DesignGenerationSettingsService.Fingerprint(direction);
        Assert.Equal(direction.PromptFingerprint, sent.GetProperty("promptFingerprint").GetString());
        Assert.Equal(revision, Package().Revision);
        direction.ReviewMode = mode;
        direction.PromptFingerprint = original;

        // 构建新包时 DeliveryTurnRevision 仍为上一轮，不能继续沿用草稿设置。
        run.DeliveryCorrectionRevision = 1;
        run.DeliveryCorrections = [new("choice", 1, "恰好 200 条也要分包。", DateTime.UtcNow)];
        var (resolved, after) = Package();
        var final = resolved.GetProperty("designDirection");
        Assert.Equal(DesignReviewModes.Light, final.GetProperty("reviewMode").GetString());
        Assert.Equal(original, final.GetProperty("promptFingerprint").GetString());
        Assert.NotEqual(revision, after);
        var updated = resolved.GetProperty("input");
        Assert.Empty(updated.GetProperty("pendingBoundaries").EnumerateArray());
        Assert.DoesNotContain("待答草稿", updated.GetProperty("userSupplied").GetProperty("instruction").GetString());
        Assert.Equal("choice", Assert.Single(updated.GetProperty("deliveryCourse").GetProperty("expectedCorrectionIds").EnumerateArray()).GetString());
    }

    [Theory]
    [InlineData("", "", "", "", false)]
    [InlineData("首次提交后在当天关闭。", "给首次操作的人写教程", "补充超时处理", "", false)]
    [InlineData("跨时区值班。", "", "", "", true)]
    [InlineData("各地按当地时间交接。", "", "", "", true)]
    [InlineData("执行人以 UTC+8 为准。", "", "", "", true)]
    [InlineData("纽约和上海两地接力。", "", "", "", true)]
    [InlineData("上海执行人提交，伦敦审核人确认。", "", "", "", true)]
    [InlineData("上海团队按上海时间 16:00 关闭，迪拜团队按迪拜时间 16:00 关闭。", "", "", "", true)]
    [InlineData("上海和柏林协作交接。", "", "", "", true)]
    [InlineData("", "请把文中日期和时间列清楚", "", "", false)]
    [InlineData("按负责人所在地的时间截止。", "", "", "", true)]
    [InlineData("", "给中美团队协作用", "", "", true)]
    [InlineData("", "给跨时区协作团队", "", "", true)]
    [InlineData("", "", "补充伦敦与东京两地协作", "", true)]
    [InlineData("", "", "", "海外值班要求", true)]
    public void WorkspaceChecksQuestionScopeAgainstMaterialAndAuthorOnly(
        string source, string focus, string correction, string title, bool expected)
    {
        var template = InformationDeliveryTemplates.All.First();
        var run = new DesignArtifactRun
        {
            Id = "delivery-context", UserId = "author", Operation = DesignArtifactOperations.Generate,
            DeliveryTemplateId = template.Id, DeliverySessionContainers = true,
            Instruction = template.BuildInstructions(focus),
            UploadedSources = [new() { FileName = "规则.md", Content = "首次提交当天 16:00 前关闭任务。" + source }],
            KnowledgeReferences = [new() { Title = title.Length > 0 ? title : "交接", Content = "执行人关闭。" }],
        };
        if (correction.Length > 0)
        {
            run.DeliveryCorrectionRevision = 1;
            run.DeliveryCorrections = [new("first", 1, correction, DateTime.UtcNow)];
        }
        var package = DesignArtifactWorkspaceContract.BuildInputPackage(run, null);
        var task = package.Files.Single(f => f.Path == "brief/task.json");
        using var doc = JsonDocument.Parse(Convert.FromBase64String(task.ContentBase64));
        var input = doc.RootElement.GetProperty("input");
        Assert.Equal(expected, input.GetProperty("deliveryCourse").GetProperty("timeZoneContext").GetBoolean());
        Assert.Contains("假设", input.GetProperty("userSupplied").GetProperty("instruction").GetString());
    }

    private const string CompleteCount = "执行人先统计总条数。少于 200 条可以单包提交，也可以分包。恰好 200 条或超过 200 条必须分包。每包必须少于 200 条。";

    [Theory]
    [InlineData(CompleteCount, "", "", "", true)]
    [InlineData(CompleteCount, "写成操作教程，保留条件和例外", "", "", true)]
    [InlineData("请统计总件数。小于 50 件可整批。等于 50 件或大于 50 件分批。每批小于 50 件。", "", "", "", true)]
    [InlineData("统计总条数。少于 200 条单包，超过 200 条分包。每包少于 200 条。", "", "", "", false)]
    [InlineData("统计总条数。少于 100 条单包，恰好 150 条或超过 200 条分包。每包少于 100 条。", "", "", "", false)]
    [InlineData(CompleteCount + "数据分为主表和附表，主表条数和附表条数单列。", "", "", "", false)]
    [InlineData(CompleteCount, "请核实总条数如何统计", "", "", false)]
    [InlineData(CompleteCount, "", "该怎么统计总条数？", "", false)]
    [InlineData(CompleteCount, "第一章标题为总条数如何统计", "", "", false)]
    [InlineData(CompleteCount + "同时列出导入条数与去重后有效条数。", "", "", "", false)]
    [InlineData(CompleteCount + "同时汇总两种数量，统计范围待定。", "", "", "", false)]
    [InlineData(CompleteCount + "两个团队分别提供订单数和商品数。", "", "", "", false)]
    [InlineData(CompleteCount, "核实作废记录是否计入", "", "", false)]
    [InlineData(CompleteCount, "", "统计口径待确定", "", false)]
    [InlineData(CompleteCount, "", "", "另一来源，作废记录不计入。", false)]
    [InlineData("先统计总条数。", "", "", "", false)]
    public void WorkspaceLimitsCountQuestionsOnlyForSingleUnambiguousTotal(
        string source, string focus, string correction, string other, bool expected)
    {
        var template = InformationDeliveryTemplates.All.First();
        var run = new DesignArtifactRun
        {
            Id = "count-review", UserId = "author", Operation = DesignArtifactOperations.Generate,
            DeliveryTemplateId = template.Id, DeliverySessionContainers = true, Instruction = template.BuildInstructions(focus),
            UploadedSources = [new() { FileName = "说明.md", Content = source }],
        };
        if (other.Length > 0) run.KnowledgeReferences = [new() { Title = "其他条件", Content = other }];
        if (correction.Length > 0)
        {
            run.DeliveryCorrectionRevision = 1;
            run.DeliveryCorrections = [new("first", 1, correction, DateTime.UtcNow)];
        }
        var task = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files.Single(f => f.Path == "brief/task.json");
        using var doc = JsonDocument.Parse(Convert.FromBase64String(task.ContentBase64));
        var input = doc.RootElement.GetProperty("input");
        Assert.Equal(expected, input.GetProperty("deliveryCourse").GetProperty("singleTotal").GetBoolean());
        Assert.Contains("统计口径", input.GetProperty("userSupplied").GetProperty("instruction").GetString());
    }

    [Fact]
    public void NarrationRemovesInStreamTagsOnlyAtProbedMp3PacketBoundaries()
    {
        byte[] tag = [0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 3, 0x54, 0x53, 0x53];
        byte[] frame = [0xff, 0xf3, 0x84, 0xc4, .. tag, 0xff, 0xf3, 0x84, 0xc4];
        // The same literal bytes inside a frame are audio, not a reason to splice it.
        byte[] voice = [.. tag, .. frame, .. tag, .. frame, .. tag, .. frame];
        const string packets = """
            {"packets":[{"pos":"13","size":"21"},{"pos":"34","size":"34"},{"pos":"68","size":"34"}]}
            """;
        byte[] expected = [.. tag, .. frame, .. frame, .. frame];
        Assert.Equal(expected, InformationDeliveryMediaRenderer.RemovePacketTags(voice, packets));
        Assert.Equal(102, voice.Length);
    }

    [Fact]
    public void NarrationNeverConsumesBytesFromTheNextPacketOrSkipsInvalidAudio()
    {
        byte[] voice = [1, 2, 3, 0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 7, 0x54, 0x53, 0x53, 0xff, 0xf3, 0x84, 0xc4, 0xff, 0xf3, 0x84, 0xc4];
        const string packets = """
            {"packets":[{"pos":"3","size":"17"},{"pos":"20","size":"4"}]}
            """;
        Assert.Throws<InvalidOperationException>(() => InformationDeliveryMediaRenderer.RemovePacketTags(voice, packets));
        voice[12] = 0x80;
        Assert.Throws<InvalidOperationException>(() => InformationDeliveryMediaRenderer.RemovePacketTags(voice, packets));
        voice[12] = 3;
        voice[16] = 0;
        Assert.Throws<InvalidOperationException>(() => InformationDeliveryMediaRenderer.RemovePacketTags(voice, packets));
    }

    [Fact]
    public void VideoFramesUseEquivalentGlyphsForUnsupportedFullWidthSignsOnly()
    {
        var font = new SixLabors.Fonts.FontCollection().Add(
            Path.Combine(AppContext.BaseDirectory, "Assets", "Fonts", "default.ttf")).CreateFont(41);
        const string title = "第五章｜练习和依据：每包＜200 条，超过时分包。";
        var line = InformationDeliveryMediaRenderer.FrameText(font, title);
        Assert.Equal("第五章|练习和依据：每包<200 条，超过时分包。", line);
        Assert.Equal("≠ ≤ ≥ ① 第五章", InformationDeliveryMediaRenderer.FrameText(font, "≠ ≤ ≥ ① 第五章"));
    }

    [Fact]
    public void AnsweringOneBoundaryKeepsOtherSourcesOpenEvenWithAnEarlierBrief()
    {
        var run = new DesignArtifactRun
        {
            Id = "partial", UserId = "author", Operation = DesignArtifactOperations.Generate,
            DeliveryTemplateId = "team-tutorial", DeliverySessionContainers = true,
            KnowledgeReferences = [new() { Title = "交接", Content = "少于 50 份可交。超过 50 份需签字。" }],
            UploadedSources = [new() { FileName = "打包.md", Content = "少于 200 条可单包提交。超过 200 条需分包。" }],
        };
        run.Instruction = InformationDeliveryBoundaries.Instruction(run);
        run.DeliveryCorrectionRevision = 1;
        run.DeliveryCorrections = [new("decision", 1, "恰好 200 条也要分包。", DateTime.UtcNow)];
        var files = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files;
        using var task = JsonDocument.Parse(Convert.FromBase64String(files.Single(f => f.Path == "brief/task.json").ContentBase64));
        var input = task.RootElement.GetProperty("input");
        var remaining = Assert.Single(input.GetProperty("pendingBoundaries").EnumerateArray());
        Assert.Equal("50 份", remaining.GetProperty("label").GetString());
        Assert.Equal("交接", remaining.GetProperty("sourceTitle").GetString());
        Assert.Contains("仅以本轮", input.GetProperty("userSupplied").GetProperty("instruction").GetString());
        Assert.Equal(new[] { "50 份", "200 条" }, InformationDeliveryBoundaries.Pending(run, 0));
    }

    [Fact]
    public void SourceNamesBindAFileAndItsFirstHeadingWithoutChangingTheOriginal()
    {
        const string content = "# 轮班规则\n\n## 分工\n\n由接班人确认。";
        var run = new DesignArtifactRun
        {
            DeliverySessionContainers = true, DeliveryTemplateId = "team-tutorial",
            KnowledgeReferences = [new() { Title = "值班版.md", Content = content }],
            UploadedSources = [new() { FileName = "ops.md", Content = "# 操作说明\n\n少于 200 条可单包提交。超过 200 条需分包。" }],
        };
        JsonElement Names()
        {
            var files = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files;
            string Read(string prefix) => Encoding.UTF8.GetString(Convert.FromBase64String(
                files.Single(f => f.Path.StartsWith(prefix, StringComparison.Ordinal)).ContentBase64));
            using var task = JsonDocument.Parse(Read("brief/task.json"));
            var input = task.RootElement.GetProperty("input");
            if (run.UploadedSources!.Count == 1)
                Assert.Equal("操作说明", Assert.Single(input.GetProperty("pendingBoundaries").EnumerateArray()).GetProperty("sourceTitle").GetString());
            return input.GetProperty("deliveryCourse").GetProperty("sourceNames").Clone();
        }
        var names = Names();
        Assert.Equal(2, names.GetArrayLength());
        Assert.Equal("轮班规则", names[0].GetProperty("title").GetString());
        Assert.Equal("值班版.md", names[0].GetProperty("fileName").GetString());
        Assert.Equal(2, names[1].GetProperty("position").GetInt32());
        Assert.Equal("操作说明", names[1].GetProperty("title").GetString());
        var parts = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files
            .Where(f => f.Path.StartsWith("knowledge/")).Select(f => Encoding.UTF8.GetString(Convert.FromBase64String(f.ContentBase64)));
        Assert.Equal(new[] { content, run.UploadedSources[0].Content }, parts);
        Assert.Equal(content, run.KnowledgeReferences[0].Content);
        run.KnowledgeReferences.Add(new() { Title = "另一份", Content = "# 轮班规则\n\n另一版。" });
        Assert.Single(Names().EnumerateArray());
        run.UploadedSources.Add(new() { FileName = "操作说明", Content = "说明\n# 内部小节" });
        Assert.Empty(Names().EnumerateArray());
        run.DeliverySessionContainers = false;
        Assert.Contains(DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files, f =>
            f.Path.StartsWith("knowledge/") && Encoding.UTF8.GetString(Convert.FromBase64String(f.ContentBase64)) == "# 值班版.md\n\n" + content);
    }

    [Fact]
    public void SourceNamesRejectDuplicateCitationsNotDistinctFilesOrExplicitAliases()
    {
        var run = new DesignArtifactRun
        {
            DeliverySessionContainers = true, DeliveryTemplateId = "team-tutorial",
            KnowledgeReferences = [new() { Title = "值班版.md", Content = "# 轮班规则\n\n由接班人确认。" }],
        };
        string? Check(string[] sources, string speech = "逐项确认", string body = "查看分工") =>
            InformationDeliveryTemplates.EditorialProblem(Course(JsonSerializer.Serialize(new
            {
                sources, openQuestions = Array.Empty<string>(),
                chapters = new[] { new { title = "分工", narration = speech, steps = new[] { "确认" }, basis = new[] { "分工" } } }
            })) with { IndexHtml = "<p>" + body + "</p>" }, run);
        string[] duplicate = ["《轮班规则》｜分工", "《值班版.md》｜分工"];
        Assert.Contains("同一份资料", Check(duplicate) ?? "");
        Assert.Contains("同一份资料", Check([], "《轮班规则》和《值班版.md》要求确认。") ?? "");
        Assert.Contains("同一份资料", Check([], body: "《值班版.md》与<b>《轮班规则》</b>") ?? "");
        Assert.Null(Check(["《轮班规则》（文件名《值班版.md》）"]));
        Assert.Null(Check([], "《值班版.md》 和 《轮班规则》 是同一份资料。"));
        Assert.Contains("同一份资料", Check([], "《轮班规则》 和 《值班版.md》 都需要确认。") ?? "");
        Assert.Contains("同一份资料", Check([], body: "<article><p><strong>《值班版.md》</strong><br>分工</p></article>"
            + "<article><p><strong>《轮班规则》</strong><br>分工</p></article>") ?? "");
        Assert.Null(Check(["《轮班规则》｜分工", "《轮班规则》｜时限"]));
        run.UploadedSources = [new() { FileName = "other.md", Content = "# 轮班规则\n\n另一原文。" }];
        Assert.Null(Check(duplicate));
    }

    [Fact]
    public void SessionBoundaryQuestionCarriesItsOriginalClauseUntilTheAuthorDecides()
    {
        const string clause = "少于 200 条可单包提交。超过 200 条需分包。";
        var run = new DesignArtifactRun
        {
            Id = "delivery-boundary", UserId = "author", Operation = DesignArtifactOperations.Generate,
            DeliveryTemplateId = "team-tutorial", DeliverySessionContainers = true,
            KnowledgeReferences = [new() { Title = "审核规则", Content = "执行人准备，审核人确认。" }],
            UploadedSources = [new() { FileName = "归档操作说明.md", Content = "## 提交数量\n\n" + clause }],
        };
        JsonElement Input()
        {
            var files = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files;
            var brief = files.Single(item => item.Path == "brief/task.json");
            Assert.Equal(2 + (run.DeliveryCorrections?.Count > 0 ? 1 : 0), files.Count(f => f.Path.StartsWith("knowledge/")));
            using var task = JsonDocument.Parse(Convert.FromBase64String(brief.ContentBase64));
            return task.RootElement.GetProperty("input").Clone();
        }

        var input = Input();
        var gap = Assert.Single(input.GetProperty("pendingBoundaries").EnumerateArray());
        Assert.Equal("200 条", gap.GetProperty("label").GetString());
        Assert.Equal("资料2第2段", gap.GetProperty("place").GetString());
        Assert.Equal("归档操作说明.md", gap.GetProperty("sourceTitle").GetString());
        Assert.Equal(clause, gap.GetProperty("sourceText").GetString());
        Assert.Contains("openQuestions", input.GetProperty("userSupplied").GetProperty("instruction").GetString());
        run.DeliveryCorrectionRevision = 1;
        run.DeliveryCorrections = [new("decision", 1, "恰好 200 条也要分包。", DateTime.UtcNow)];
        Assert.Empty(Input().GetProperty("pendingBoundaries").EnumerateArray());
        Assert.Equal("## 提交数量\n\n" + clause, run.UploadedSources[0].Content);
    }

    [Fact]
    public void AuthorReviewForkRequiresCurrentUnarchivedResultAndKeepsOriginalDecisions()
    {
        var hash = new string('a', 64);
        var original = new DesignArtifactRun
        {
            Status = RunStatuses.Done, DeliveryTemplateId = "team-tutorial", WorkspaceResultSha256 = hash,
            DeliveryAppliedRevision = 1, DeliveryCorrectionRevision = 1,
            DeliveryCorrections = [new(Guid.NewGuid().ToString("D"), 1, "分包", DateTime.UtcNow)],
        };
        var id = Guid.NewGuid().ToString("N");
        Assert.True(DeliveryReview.CanRevise(original, hash, "按关闭时间"));
        var revision = new DesignArtifactRun();
        DeliveryReview.Append(original, revision, id, "按关闭时间", DateTime.UtcNow);
        Assert.Single(original.DeliveryCorrections!);
        Assert.Equal(1, original.DeliveryCorrectionRevision);
        Assert.Equal(2, revision.DeliveryCorrectionRevision);
        Assert.Equal(0, revision.DeliveryAppliedRevision);
        Assert.True(DeliveryReview.Matches(original, revision, id, "按关闭时间"));
        Assert.False(DeliveryReview.Matches(original, revision, id, "按提交时间"));
        Assert.False(DeliveryReview.CanRevise(original, hash, "  "));
        Assert.False(DeliveryReview.CanRevise(original, new string('b', 64), "按关闭时间"));
        original.Status = RunStatuses.Running;
        Assert.False(DeliveryReview.CanRevise(original, hash, "按关闭时间"));
        original.Status = RunStatuses.Done;
        original.DeliveryArchive = new();
        Assert.False(DeliveryReview.CanRevise(original, hash, "按关闭时间"));
    }

    [Theory]
    [InlineData("少于 200 条可单包提交。超过 200 条需分包。", "200 条")]
    [InlineData("**少于 ２００ 条**直接交。\n超过 ２００ 条应分包。恰好200条尚未规定。", "200 条")]
    [InlineData("数量 < 30 条单包，> 30 条需审批。", "30 条")]
    [InlineData("超过10人走审批，少于 10 人直接参与。", "10 人")]
    [InlineData("低于 2.5 万元组长确认，高于 2.5 万元经理确认。", "2.5 万元")]
    public void StrictLimitsRequireAnActualDecision(string text, string expected)
    {
        var run = new DesignArtifactRun { DeliveryTemplateId = "team-tutorial", UploadedSources = [new() { Content = text }] };
        var gaps = InformationDeliveryBoundaries.Pending(run);
        Assert.Equal(expected, Assert.Single(gaps));
        Assert.Contains("恰好 " + expected, InformationDeliveryBoundaries.Instruction(run));
        run.DeliveryCorrections = [new(Guid.NewGuid().ToString(), 1, $"请比较恰好 {expected} 怎么处理？", DateTime.UtcNow)];
        Assert.Single(InformationDeliveryBoundaries.Pending(run));
        run.DeliveryCorrections.Add(new(Guid.NewGuid().ToString(), 2, $"恰好{expected}如何处理尚未明确。请把时限改为17点。", DateTime.UtcNow));
        Assert.Single(InformationDeliveryBoundaries.Pending(run));
        run.DeliveryCorrections.Add(new(Guid.NewGuid().ToString(), 3, $"恰好 {expected} 时也需送审。", DateTime.UtcNow));
        Assert.Single(InformationDeliveryBoundaries.Pending(run, 2));
        Assert.Empty(InformationDeliveryBoundaries.Pending(run));
    }

    [Theory]
    [InlineData("每批少于 200 条可直接提交，累计超过 200 条先审批。")]
    [InlineData("不超过 200 条可一次交，超过 200 条应拆包。")]
    [InlineData("少于 200 条可一次交，超过 200 人需审批。")]
    [InlineData("少于 20 条可一次交，超过 200 条应拆包。")]
    [InlineData("少于 200 条可单包提交。超过 200 条需分包。等于 200 条时走人工审批。")]
    [InlineData("少于 200 条可单包提交。\n\n## 其他事项\n超过 200 条须审核。")]
    [InlineData("不少于 200 条可提交。超过 200 条需分包。")]
    public void CompleteOrUnrelatedRulesAreNotBlocked(string text)
    {
        var run = new DesignArtifactRun { DeliveryTemplateId = "team-tutorial", KnowledgeReferences = [new() { Content = text }] };
        Assert.Empty(InformationDeliveryBoundaries.Pending(run));
    }

    [Fact]
    public void RevisionsKeepUnrelatedConditionsWhileReplacingOnlyExplicitCorrections()
    {
        var run = new DesignArtifactRun
        {
            Id = "updates", UserId = "author", Operation = DesignArtifactOperations.Generate,
            DeliveryTemplateId = "team-tutorial", DeliverySessionContainers = true,
            DeliveryAppliedRevision = 1, DeliveryCorrectionRevision = 3,
            DeliveryCheckpoint = new("saved", "hash", "previous", "input", 1, null, DateTime.UtcNow),
            DeliveryCorrections = [
                new("schedule", 1, "周三通知，保留书面回执。", DateTime.UtcNow),
                new("weekday", 2, "通知时间从周三改到周一。", DateTime.UtcNow),
                new("style", 3, "缩短第二章。", DateTime.UtcNow)
            ]
        };
        var files = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files;
        using var task = JsonDocument.Parse(Convert.FromBase64String(files.Single(item => item.Path == "brief/task.json").ContentBase64));
        var instruction = task.RootElement.GetProperty("input").GetProperty("userSupplied").GetProperty("instruction").GetString();
        Assert.Contains("同一事项的明确更正", instruction);
        Assert.Contains("未涉及的条件继续保留", instruction);
        Assert.Contains("编辑要求不改变业务规则", instruction);
        Assert.DoesNotContain("保持原执行含义", instruction);
        var corrections = Encoding.UTF8.GetString(Convert.FromBase64String(files.Single(item => item.Path == "knowledge/author-corrections.md").ContentBase64));
        Assert.Contains("裁定 1 · 已应用", corrections);
        Assert.Contains("周三通知，保留书面回执。", corrections);
        Assert.Contains("裁定 2 · 本轮新增", corrections);
        Assert.Contains("裁定 3 · 本轮新增", corrections);
        Assert.Contains("通知时间从周三改到周一", corrections);
        Assert.Contains("缩短第二章", corrections);
    }

    [Fact]
    public void OpenChoicesDoNotCreateAnApprovalStepOrEraseRealGaps()
    {
        const string terms = "普通材料可以现场交，也可以邮寄。紧急件少于 10 份现场交，超过 10 份邮寄。";
        var run = new DesignArtifactRun
        {
            Id = "choice", UserId = "author", Operation = DesignArtifactOperations.Generate,
            DeliveryTemplateId = "team-tutorial", DeliverySessionContainers = true,
            UploadedSources = [new() { FileName = "递交说明.md", Content = terms }],
        };
        var brief = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files.Single(item => item.Path == "brief/task.json");
        using var task = JsonDocument.Parse(Convert.FromBase64String(brief.ContentBase64));
        Assert.Single(task.RootElement.GetProperty("input").GetProperty("pendingBoundaries").EnumerateArray());
        var instruction = task.RootElement.GetProperty("input").GetProperty("userSupplied").GetProperty("instruction").GetString();
        Assert.Contains("原文明示多种做法都允许", instruction);
        Assert.Contains("不得追问由谁选择", instruction);
        Assert.Contains("条件冲突或缺失", instruction);
        Assert.Contains("同一位置", instruction);
        Assert.Contains("Preserve explicitly allowed alternatives", DesignArtifactPromptBuilder.BuildRemoteEnvelope(run));
        Assert.Equal(terms, run.UploadedSources[0].Content);
    }

    [Fact]
    public void ReadersGetTheCurrentRuleBeforeCompetingQuotesAndHearTheSourceTitle()
    {
        foreach (var template in InformationDeliveryTemplates.All)
        {
            var instruction = template.BuildInstructions(null);
            Assert.Contains("先写生效条件、例外和对应行动", instruction);
            Assert.Contains("就地标明已被哪一条裁定替代", instruction);
            Assert.Contains("原文标题和小节", instruction);
            Assert.Contains("总量与每份上限", instruction);
            Assert.DoesNotContain("第二个工作日", instruction);
        }
        var run = new DesignArtifactRun { DeliveryTemplateId = "team-tutorial" };
        Assert.Contains("before competing quotes", DesignArtifactPromptBuilder.BuildRemoteEnvelope(run));
        run.DeliveryTemplateId = null;
        Assert.DoesNotContain("before competing quotes", DesignArtifactPromptBuilder.BuildRemoteEnvelope(run));
    }

    [Fact]
    public void RequireDecisionsOnlyForGapsThatChangeTheAssignedTask()
    {
        var template = InformationDeliveryTemplates.All.First();
        var instruction = template.BuildInstructions(null);
        Assert.Contains("会改变执行结果的缺口或冲突", instruction);
        Assert.Contains("不影响当前行动的扩展细节", instruction);
        Assert.Contains("同一处缺口只问一次", instruction);
        Assert.Contains("移除已解决的问题", instruction);
        Assert.Contains("不能擅自补上等号", instruction);
        var run = new PrdAgent.Core.Models.DesignArtifactRun { DeliveryTemplateId = template.Id };
        var command = DesignArtifactPromptBuilder.BuildRemoteEnvelope(run);
        Assert.Contains("Only ask about missing facts that change the requested actions", command);
        Assert.Contains("uncovered boundaries", command);
        run.DeliveryTemplateId = null;
        Assert.DoesNotContain("Only ask about missing facts", DesignArtifactPromptBuilder.BuildRemoteEnvelope(run));
    }

    [Fact]
    public void RemoteInstructionSavesSourceBasedQuestionsBeforeTheWebPage()
    {
        var run = new PrdAgent.Core.Models.DesignArtifactRun { DeliveryTemplateId = "team-tutorial" };
        var command = DesignArtifactPromptBuilder.BuildRemoteEnvelope(run);
        Assert.Contains("assets/delivery.json", command);
        Assert.Contains("openQuestions", command);
        Assert.True(command.IndexOf("assets/delivery.json", StringComparison.Ordinal)
            < command.IndexOf("index.html", StringComparison.Ordinal));
        run.DeliveryTemplateId = null;
        Assert.DoesNotContain("assets/delivery.json", DesignArtifactPromptBuilder.BuildRemoteEnvelope(run));
    }

    [Fact]
    public void CatalogHasAnIllustratedExampleForEverySection()
    {
        Assert.NotEmpty(InformationDeliveryTemplates.All);
        foreach (var template in InformationDeliveryTemplates.All)
        {
            Assert.Equal(template, InformationDeliveryTemplates.Find(template.Id, template.Version));
            Assert.NotEmpty(template.Sections);
            Assert.All(template.Sections, section =>
            {
                Assert.False(string.IsNullOrWhiteSpace(section.Title));
                Assert.False(string.IsNullOrWhiteSpace(section.Purpose));
                Assert.False(string.IsNullOrWhiteSpace(section.Example));
            });
        }
    }

    [Theory]
    [InlineData("user-example", "1")]
    [InlineData("team-tutorial", "old-version")]
    public void CatalogRejectsUnknownAndStaleTemplateVersions(string id, string version)
    {
        Assert.Null(InformationDeliveryTemplates.Find(id, version));
    }

    [Fact]
    public void InstructionsIncludeSkeletonAndAuthorFocusButExcludeIllustrativeFacts()
    {
        var template = InformationDeliveryTemplates.Find("team-tutorial", "1")!;
        var empty = template.BuildInstructions("  ");
        var focused = template.BuildInstructions("仅面向审核人");
        foreach (var section in template.Sections)
        {
            Assert.Contains(section.Title, empty);
            Assert.Contains(section.Purpose, empty);
            Assert.DoesNotContain(section.Example, focused);
        }

        Assert.DoesNotContain("仅面向审核人", empty);
        Assert.Contains("仅面向审核人", focused);
        Assert.Contains("作者指定章数和顺序", focused);
    }

    [Fact]
    public void SpokenPracticeTeachesTheDecisionWithoutReadingEditingNotesAloud()
    {
        var text = InformationDeliveryTemplates.Find("team-tutorial", "1")!.BuildInstructions(null);
        Assert.Contains("先读题，留给学员判断，再说明答案和依据", text);
        Assert.Contains("不要朗读出题限制、制作说明或自查过程", text);
    }

    [Fact]
    public void VerifiedCourseRequiresTheStructuredArtifactAndNoUnresolvedQuestions()
    {
        var missing = Assert.Throws<DeliveryCourseRejection>(() => InformationDeliveryTemplates.EnsureReadyCourse(new("", [])));
        Assert.Equal("delivery_course_missing", missing.Reason);
        Assert.Throws<InvalidOperationException>(() => InformationDeliveryTemplates.EnsureReadyCourse(Course("""
            {"chapters":[{"title":"越过阈值","narration":"按例外处理","steps":["通知审核"],"basis":["资料 A §2"]}],"openQuestions":["等于阈值怎么做？"]}
            """)));
        var invalid = Assert.Throws<DeliveryCourseRejection>(() => InformationDeliveryTemplates.EnsureReadyCourse(Course("""
            {"chapters":[{"title":"阈值","narration":"按例外处理","steps":["通知审核"],"basis":[]}],"openQuestions":[]}
            """)));
        Assert.Equal("delivery_chapter_invalid", invalid.Reason);
        InformationDeliveryTemplates.EnsureReadyCourse(Course("""
            {"chapters":[{"title":"等于阈值","narration":"必须请审核人确认","steps":["通知审核"],"basis":["作者裁定 1"],"practice":{"question":"谁来确认？","answer":"审核人"}}],"openQuestions":[]}
            """));
    }

    [Theory]
    [InlineData("./knowledge/upload-01-source-A.md")]
    [InlineData("./knowledge/01-0123456789abcdef/source.pdf")]
    [InlineData("knowledge/upload-01-source-A.md")]
    [InlineData("knowledge/01-0123456789abcdef/source.md")]
    [InlineData("knowledge/01-1219.md.md")]
    [InlineData("knowledge/author-corrections.md")]
    [InlineData("/workspace/knowledge/01-.md.md")]
    public void WorkLocationsAreNotReaderSourcesWhenFinishingOrArchiving(string location)
    {
        var run = new DesignArtifactRun { DeliverySessionContainers = true };
        var course = Course("""
            {"chapters":[{"title":"审核","narration":"逐包确认","steps":["逐包确认"],"basis":["归档说明（LOCATION）"]}],"openQuestions":[]}
            """.Replace("LOCATION", location));
        var clean = Course("""
            {"chapters":[{"title":"审核","narration":"逐包确认","steps":["逐包确认"],"basis":["归档说明"]}],"openQuestions":[]}
            """);
        Assert.Contains("工作区路径", InformationDeliveryTemplates.EditorialProblem(course, run));
        Assert.Contains("工作区路径", InformationDeliveryTemplates.EditorialProblem(clean with
        {
            IndexHtml = $"<head><title>{location}</title></head><body><h1>审核</h1></body>"
        }, run));
        Assert.Contains("工作区路径", InformationDeliveryTemplates.EditorialProblem(clean with
        {
            IndexHtml = "<p>来源：" + location.Replace("/", "&#47;") + "</p>"
        }, run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(clean with
        {
            IndexHtml = $"<p>source-A.md 见 https://docs.example.org/guide/{location.TrimStart('/')}</p>" +
                "<p>https://docs.example.org/page?file=knowledge/upload-01-source.md</p><p>knowledge/01-policy.md.html</p>"
        }, run));
    }

    [Fact]
    public void FinalAndRecoveredDeliveryCheckTheTitleThatTheReaderWillSee()
    {
        var clean = Course("""
            {"chapters":[{"title":"审核","narration":"逐包确认","steps":["逐包确认"],"basis":["归档规则"]}],"openQuestions":[]}
            """);
        var titleOnly = clean with
        {
            IndexHtml = "<head><title>作者裁定—角色数量不代表人数</title></head><body><h1>逐包确认</h1></body>"
        };
        var run = new DesignArtifactRun { DeliverySessionContainers = true };
        Assert.NotNull(InformationDeliveryTemplates.EditorialProblem(titleOnly, run));
        run.DeliveryCorrectionsClosedAt = DateTime.UtcNow;
        Assert.NotNull(InformationDeliveryTemplates.EditorialProblem(titleOnly, run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(clean with
        {
            IndexHtml = "<head><title>审核指南</title><!--角色数量不代表人数--></head><body><h1>逐包确认</h1></body>"
        }, run));
    }

    [Fact]
    public void ReportedCorrectionsCannotTurnEditingInstructionsIntoAnAuthorDecision()
    {
        const string note = "角色数量不代表人数";
        var run = new DesignArtifactRun
        {
            DeliverySessionContainers = true, DeliveryTurnRevision = 1,
            DeliveryCorrections = [new("a", 1, "按原文逐包确认。", DateTime.UtcNow)],
        };
        var course = Course("""
            {"chapters":[{"title":"审核","narration":"按原文逐包确认。","steps":["逐包确认"],"basis":["作者裁定—角色数量不代表人数。"],
              "practice":{"question":"谁确认？","answer":"审核人"}}],"openQuestions":[],"appliedCorrections":["a"]}
            """);
        Assert.False(InformationDeliveryTemplates.ValidateSessionCourse(course, ["a"]));
        Assert.NotNull(InformationDeliveryTemplates.EditorialProblem(course, run));
        run.DeliveryCorrections = [new("a", 1, note, DateTime.UtcNow)];
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(course, run));
        run.DeliveryCorrections.Add(new("b", 2, "请删除“角色数量不代表人数”，这不是我的裁定。", DateTime.UtcNow));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(course, run));
        run.DeliveryTurnRevision = 2;
        Assert.NotNull(InformationDeliveryTemplates.EditorialProblem(course, run));
        var htmlOnly = Course("""
            {"chapters":[{"title":"审核","narration":"逐包确认","steps":["逐包确认"],"basis":["归档规则"]}],"openQuestions":[]}
            """) with { IndexHtml = "<p>作者裁定：‘角色数量<b>不代表</b>人数’</p>" };
        Assert.NotNull(InformationDeliveryTemplates.EditorialProblem(htmlOnly, run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(htmlOnly with { IndexHtml = "<p>逐包确认</p>" }, run));
    }

    [Fact]
    public void SessionDraftCanWaitForTheAuthorAndCannotInventAnAppliedReceipt()
    {
        var waiting = Course("""
            {"chapters":[{"title":"处理边界","narration":"先核对原文","steps":["查看资料 A"],"basis":["资料 A §2"]}],
             "openQuestions":["等于阈值怎么做？"]}
            """);
        Assert.True(InformationDeliveryTemplates.ValidateSessionCourse(waiting, []));
        Assert.Throws<DeliveryCourseRejection>(() => InformationDeliveryTemplates.ValidateSessionCourse(waiting, ["a"]));
        var duplicate = Course("""
            {"chapters":[{"title":"处理边界","narration":"按补答执行","steps":["逐包提交"],"basis":["作者裁定 1"],
              "practice":{"question":"谁来确认？","answer":"审核人"}}],"openQuestions":[],"appliedCorrections":["a","a"]}
            """);
        Assert.Throws<DeliveryCourseRejection>(() => InformationDeliveryTemplates.ValidateSessionCourse(duplicate, ["a"]));
        var closed = Course("""
            {"chapters":[{"title":"处理边界","narration":"按补答执行","steps":["逐包提交"],"basis":["作者裁定 1"],
              "practice":{"question":"谁来确认？","answer":"审核人"}}],"openQuestions":[],"appliedCorrections":["a"]}
            """);
        Assert.Throws<DeliveryCourseRejection>(() => InformationDeliveryTemplates.ValidateSessionCourse(closed, []));
        Assert.False(InformationDeliveryTemplates.ValidateSessionCourse(closed, ["a"]));
    }

    [Fact]
    public void Narration_ValidatesEverySpokenSpanAgainstTheConfirmedChapter()
    {
        InformationDeliveryChapter[] chapters = [new("提交", "逐包提交。审核人逐包确认。", []), new("时限", "16:00 前。", [])];
        var matched = InformationDeliveryMediaRenderer.MatchNarration(chapters, ["逐包提交。", "审核人逐包确认。", "16:00 前。"]);
        Assert.NotNull(matched);
        Assert.Equal(new[] { 0, 0, 1 }, matched.Select(part => part.Chapter));
        Assert.Equal(new[] { 0, 5, 0 }, matched.Select(part => part.Offset));
        Assert.Null(InformationDeliveryMediaRenderer.MatchNarration(chapters, ["逐包提交。", "16:00 前。"]));
        Assert.Null(InformationDeliveryMediaRenderer.MatchNarration(chapters, ["审核人逐包确认。", "逐包提交。", "16:00 前。"]));
        Assert.Null(InformationDeliveryMediaRenderer.MatchNarration(chapters, ["逐包提交。审核人逐包确认。16:00 前。"]));
        Assert.Null(InformationDeliveryMediaRenderer.MatchNarration(chapters, ["逐包提交。审核人逐包确认。", "16:00 前。", "16:00 前。"]));
    }

    private const string PracticeCourse = """
        {"chapters":[
          {"title":"数量界线","narration":"查原文。","steps":["核对"],"basis":["提交数量"],
           "practice":{"question":"199 条、200 条、201 条分别如何提交？","answer":"199 条可单包。201 条需要分包。"}},
          {"title":"提交","narration":"查数量。","steps":["逐包提交"],"basis":["提交数量"],
           "practice":{"question":"超过 200 条呢？","answer":"超过 200 条需分包。"}}
        ],"appliedCorrections":["first"],"openQuestions":["由谁确认？"]}
        """;
    private static DesignArtifactRun PracticeRun() => new()
    {
        Id = "practice", UserId = "author", Operation = DesignArtifactOperations.Generate,
        DeliveryTemplateId = "team-tutorial", DeliverySessionContainers = true,
        Instruction = "请用 199 条和 201 条举例",
        KnowledgeReferences = [new() { Title = "归档要求", Content = "少于 200 条可单包提交。超过 200 条需分包。" }],
        DeliveryCheckpoint = new("source", "frozen", "previous", "input", 1, null, DateTime.UtcNow),
        DeliveryTurnRevision = 1, DeliveryCorrectionRevision = 1,
        DeliveryCorrections = [new("first", 1, "恰好 200 条也要分包。", DateTime.UtcNow)],
    };

    private static ParsedDesignWorkspaceResult ActionCourse(string step) => Course($$"""
        {"chapters":[{"title":"时限","narration":"先核对适用时限。","steps":["{{step}}"],"basis":["操作说明"]}],
         "openQuestions":[],"appliedCorrections":["first"]}
        """);

    [Theory]
    [InlineData("超过首次提交当天 16:00 时，逐包明确确认仍然适用。审核人还须明确批准超时并记录原因。")]
    [InlineData("超过 16:00 后，审核人仍须逐包确认。随后还应明确批准并登记原因。")]
    [InlineData("晚于 16:00 时，仍须完成逐项确认；审核人还须批准。")]
    public void TimeBranchIncludesItsFollowUpInstructions(string late)
    {
        var run = CutoffRun();
        var speech = Course($$"""
            {"chapters":[{"title":"处理超时例外","narration":"{{late}}","steps":["逐包确认"],"basis":["时限与例外"]}],
             "openQuestions":[],"appliedCorrections":[]}
            """);
        Assert.Contains("时限", InformationDeliveryTemplates.EditorialProblem(speech, run));
        Assert.Contains("时限", InformationDeliveryTemplates.EditorialProblem(ActionCourse(late), run));
    }

    [Theory]
    [InlineData("超过首次提交当天 16:00 后", true)]
    [InlineData("晚于 16:00", true)]
    [InlineData("超时时", false)]
    [InlineData("达到或超过 16:00 时", false)]
    [InlineData("超过 16:00 提交其他申请后", false)]
    [InlineData("超过 18:00 后", false)]
    public void TimeBranchIncludesTheListUnderItsHeading(string heading, bool reject)
    {
        var result = ActionCourse(OriginalCutoff) with
        {
            IndexHtml = $"<p>{OriginalCutoff}</p><article><h3>{heading}</h3><ol>" +
                "<li><span>01</span>审核人仍要逐包明确确认。</li><li><span>02</span>审核人须明确批准超时并记录原因。</li></ol></article>"
        };
        var issue = InformationDeliveryTemplates.EditorialProblem(result, CutoffRun());
        if (reject) Assert.Contains("时限", issue);
        else Assert.Null(issue);
    }

    [Theory]
    [InlineData("超过 16:00 后能否关闭？仍须逐包确认。审核人还需明确批准。")]
    [InlineData("例如超过 16:00 时已有确认。超时时须由审核人批准。")]
    [InlineData("超过 16:00 后可以浏览。超时时仍须批准。")]
    [InlineData("超过 16:00 提交其他申请。主管须明确批准。")]
    [InlineData("超过 16:00 时，逐包确认仍然适用。审核人随后批准采购申请。")]
    [InlineData("超过 16:00 时，逐包确认仍然适用。16:00 整也需要审核人批准。")]
    public void TimeBranchKeepsExamplesAndUnrelatedDecisions(string text) =>
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(text), CutoffRun()));

    private const string ShiftSource = "# 交接手册\n\n## 交接顺序\n先填交接单，再通知对方。\n\n## 紧急例外\n接班人无法到场时，值班主管指定代班人。";
    private const string RoleRow = "<div><strong>值班主管</strong><p>接班人无法到场时指定代班人。</p></div>";

    [Theory]
    [InlineData("依据：《交接手册》—“交接顺序”", true)]
    [InlineData("依据：《交接手册》—“紧急例外”", false)]
    [InlineData("依据：《交接手册》—“交接顺序”、“紧急例外”", false)]
    [InlineData("步骤一依据：《交接手册》—“交接顺序”", false)]
    public void RoleTableSourceMustCoverItsOwnConditions(string footer, bool problem)
    {
        var run = CutoffRun(ShiftSource);
        var result = ActionCourse("核对交接单。") with
        {
            IndexHtml = $"<section>{RoleRow}<p>{footer}</p></section><section>接班人无法到场时，值班主管指定代班人。<p>依据：《交接手册》—“紧急例外”</p></section>"
        };
        var actual = InformationDeliveryTemplates.EditorialProblem(result, run);
        if (problem) Assert.Contains("紧急例外", actual);
        else Assert.Null(actual);
        var shared = ShiftSource.Replace("先填交接单", "接班人无法到场时指定代班人。先填交接单");
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(result, CutoffRun(shared)));
        var separate = result with { IndexHtml = "<section>先填交接单。<p>依据：《交接手册》—“交接顺序”</p></section><section>" + RoleRow + "</section>" };
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(separate, run));
    }

    [Fact]
    public void TimeBranchFollowsAdjacentStepsButPreservesSpecificExamples()
    {
        var run = CutoffRun();
        const string late = "超过首次提交当天 16:00 时，逐包明确确认仍然适用";
        const string approval = "审核人还须明确批准并记录超时原因。";
        var split = Course($$"""
            {"chapters":[{"title":"处理例外","narration":"核对关单条件","steps":["{{late}}。","{{approval}}"],"basis":["时限与例外"]}],
             "openQuestions":[],"appliedCorrections":[]}
            """);
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse("例如，任务已超过 16:00。审核人仍须逐包明确确认。" + approval), run));
        Assert.Contains("时限", InformationDeliveryTemplates.EditorialProblem(ActionCourse(late + "，" + approval), run));
        Assert.Contains("时限", InformationDeliveryTemplates.EditorialProblem(split, run));
    }

    [Fact]
    public void SectionSummaryKeepsSharedSourcesAndSeparateRoleCards()
    {
        var run = CutoffRun(ShiftSource + "\n\n## 完成条件\n若有一项未确认，交班人继续负责，不能直接离岗。");
        string? Issue(string html) => InformationDeliveryTemplates.EditorialProblem(ActionCourse("查看交接单。") with { IndexHtml = html }, run);
        var list = "<section><div><div>交班人：在交接完成前继续负责。</div>" + RoleRow;
        const string footer = "<p>依据：《交接手册》—&ldquo;交接顺序&rdquo;、“紧急例外”";
        Assert.Contains("完成条件", Issue(list + footer + "</p></div></section>"));
        Assert.Null(Issue(list + footer + "、“完成条件”</p></div></section>"));
        Assert.Null(Issue("<section><article>" + RoleRow + "依据见“紧急例外”。</article>" +
            "<article>先填交接单。<p>依据：《交接手册》—“交接顺序”</p></article></section>"));
        var package = DesignArtifactWorkspaceContract.BuildInputPackage(run, null);
        using var task = JsonDocument.Parse(Convert.FromBase64String(package.Files.Single(f => f.Path == "brief/task.json").ContentBase64));
        var sections = task.RootElement.GetProperty("input").GetProperty("deliveryCourse").GetProperty("sectionEvidence").GetProperty("sections");
        Assert.Equal("继续负责", sections[2].GetProperty("anchors")[0].GetString());
    }

    private const string TotalAndCap = "少于 60 份可单包提交。达到 60 份时需分包。每包必须少于 60 份。";
    private const string Inverted = "先检查每包都少于 60 份，再按提交总数选择单包或分包。";

    [Theory]
    [InlineData(Inverted)]
    [InlineData("先准备好归档包后，再按总数决定是否分包。")]
    [InlineData("先检查每包都少于 60 份。提交总量少于 60 份时，可以单包，也允许分包。")]
    [InlineData("请先核对每一包的数量，再判断是否要分包。")]
    public void GroupDecisionCannotRequireInspectingTheResultFirst(string invalid)
    {
        var run = CutoffRun(TotalAndCap);
        var lesson = Course($$"""
            {"chapters":[{"title":"准备","narration":"{{invalid}}","steps":["按总量选择"],"basis":["操作说明"]}],
             "openQuestions":[],"appliedCorrections":[]}
            """);
        var page = ActionCourse("按总量选择") with { IndexHtml = $"<p>{invalid}</p>" };
        foreach (var result in new[] { lesson, page, ActionCourse(invalid) })
            Assert.Contains("分组", InformationDeliveryTemplates.EditorialProblem(result, run));
    }

    [Theory]
    [InlineData("每包都要少于 60 份。根据提交总数选择单包或分包。")]
    [InlineData("执行人负责准备归档包。先按总数选择单包或分包，再按所选方式准备各包。")]
    [InlineData("先按总数选择分包。执行人准备归档包。核对并判断每个分包是否少于60份。")]
    [InlineData("执行人准备归档包。审核人不必选择分包方式。")]
    [InlineData("先核对每包的上限，再按总数决定是否分包。")]
    [InlineData("先核对每包的数量上限，再按总数决定是否分包。")]
    [InlineData("分包后，先检查每包都少于 60 份，再决定是否重新分包。")]
    [InlineData("先按总数选择单包或分包，准备好后检查每包都少于 60 份。")]
    [InlineData("完成分包后，先检查每包都少于 60 份。")]
    [InlineData("不要" + Inverted)]
    [InlineData("是否先检查每包都少于 60 份，再按总数决定是否分包？")]
    public void GroupDecisionPreservesLimitsQuestionsAndChecksOnExistingGroups(string valid)
    {
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(valid), CutoffRun(TotalAndCap)));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(Inverted), CutoffRun(TotalAndCap + Inverted)));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(Inverted), CutoffRun("每包少于 60 份。")));
    }

    [Fact]
    public void GroupDecisionChecksConsecutiveStepsInOneChapter()
    {
        var result = Course("""
            {"chapters":[{"title":"分组","narration":"看总量","steps":["先检查每包都少于60份。","再按提交总数选择单包或分包。"],"basis":["操作说明"]}],
             "openQuestions":[],"appliedCorrections":[]}
            """);
        Assert.Contains("分组步骤", InformationDeliveryTemplates.EditorialProblem(result, CutoffRun(TotalAndCap)));
        var page = "<ol><li>先检查每包都少于60份。</li><li>再按提交总数选择单包或分包。</li></ol>";
        Assert.Contains("分组步骤", InformationDeliveryTemplates.EditorialProblem(ActionCourse("看总量") with { IndexHtml = page }, CutoffRun(TotalAndCap)));
    }

    [Fact]
    public void GroupDecisionMustPrecedePreparingTheGroupsInAnOrderedList()
    {
        const string prepare = "执行人准备归档包，并确保每个归档包少于 60 份。";
        const string choose = "执行人按总数条件选择允许的单包或分包方式。";
        static ParsedDesignWorkspaceResult Ordered(string first, string second) => Course($$"""
            {"chapters":[{"title":"执行人操作","narration":"按总数决定提交方式","steps":["{{first}}","{{second}}"],"basis":["操作说明"]}],
             "openQuestions":[],"appliedCorrections":[]}
            """);
        var run = CutoffRun(TotalAndCap);
        Assert.Contains("分组步骤", InformationDeliveryTemplates.EditorialProblem(Ordered(prepare, choose), run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(Ordered(choose, prepare), run));
        foreach (var first in new[] { "先准备归档包的原始资料。", "每个归档包必须少于 60 份。", "不要先准备归档包。", "是否要先准备归档包？", "准备审核批次。", "核对每个包的数量上限。" })
            Assert.Null(InformationDeliveryTemplates.EditorialProblem(Ordered(first, choose), run));
        foreach (var existing in new[] { "原件已有分包。", "已有归档包。", "原件已分包。" })
            Assert.Null(InformationDeliveryTemplates.EditorialProblem(Ordered(prepare, choose), CutoffRun(TotalAndCap + existing)));
        Assert.Contains("分组步骤", InformationDeliveryTemplates.EditorialProblem(Ordered(prepare, choose), CutoffRun(TotalAndCap + "已有原始资料。")));
    }

    [Fact]
    public void NumberedHeadingsKeepDecisionBeforePackingAcrossExplanatoryText()
    {
        const string first = "<li><span>01</span><div><h3>准备归档包</h3><p>执行人负责准备归档包。资料没有增加其他准备步骤。</p></div></li>";
        const string second = "<li><span>02</span><div><h3>按总数确定分包</h3><p>按总量选择适用方式。</p></div></li>";
        string? Check(string items, string extra = "") => InformationDeliveryTemplates.EditorialProblem(
            ActionCourse("核对规则。") with { IndexHtml = "<ol>" + items + "</ol>" }, CutoffRun(TotalAndCap + extra));
        Assert.Contains("分组步骤", Check(first + second));
        Assert.Contains("分组步骤", Check(first + second.Replace("按总数确定分包", "判断并分包")));
        Assert.Contains("分组步骤", Check(first.Replace("01", "步骤一") + second.Replace("02", "步骤二")));
        Assert.Contains("分组步骤", Check(first.Replace("</li>", "") + second));
        Assert.Null(Check("<li>准备归档包。</li></ol><ol><li>按总数确定分包。</li>"));
        Assert.Null(Check("<li>准备归档包。</li><li>按总数判断是否分包？</li>"));
        Assert.Contains("分组步骤", Check(first + "<li hidden>无关项</li>" + second));
        Assert.Null(Check(second + first));
        Assert.Null(Check(first + second, "原件已有分包。"));
        Assert.Null(Check(first + second.Replace("按总数确定分包", "核对分包数量上限")));
        Assert.Null(Check(first + second.Replace("按总数确定分包", "是否需要分包？")));
        Assert.Null(Check(first + "</ol><ol>" + second));
        Assert.Null(Check(first.Replace("准备归档包", "准备归档包的原始资料") + second));
        Assert.Null(Check(first.Replace("执行人负责准备归档包。", "这里只收集原始材料，还不组包。") + second));
        Assert.Null(Check(first.Replace("<h3>", "<h3 hidden>") + second));
        Assert.Null(Check("<li>查看原文<ol>" + first + "</ol></li>" + second));
    }

    [Fact]
    public void CourseStepDecisionCanBeAnActionInsteadOfAQuestion()
    {
        const string prepare = "执行人准备归档包。";
        const string split = "执行人按数量条件分包，每包必须少于 60 份。";
        string? Check(params string[] steps) => InformationDeliveryTemplates.EditorialProblem(Course($$"""
            {"chapters":[{"title":"执行人操作","narration":"按原件执行。","steps":{{JsonSerializer.Serialize(steps)}},"basis":["操作说明"]}],
            "openQuestions":[],"appliedCorrections":[]}
            """), CutoffRun(TotalAndCap));
        Assert.Contains("分组步骤", Check(prepare, split));
        Assert.Null(Check(split, prepare));
        Assert.Null(Check("执行人准备归档包所需的资料。", split));
        Assert.Null(Check("执行人负责准备归档包。", split));
        Assert.Null(Check("不要先准备归档包。", split));
        Assert.Null(Check("执行人按已选方式准备归档包。", "按总数核对分包后的数量。"));
        Assert.Null(Check(prepare, "执行人按总数核对分包后每包的条数。"));
        Assert.Null(Check(prepare, "执行人无需按数量条件分包。"));
        Assert.Null(Check(prepare, "按总数分批。"));
        Assert.Null(Check(prepare, "按总数判断是否分包？"));
    }

    [Fact]
    public void SubmissionCannotPrecedePreparationInTheSameOrderedSteps()
    {
        const string submit = "作者裁定：每包必须少于 200 条。执行人逐包提交归档包。";
        const string prepare = "执行人准备归档包。";
        var run = CutoffRun("少于 200 条可单包提交。超过 200 条需分包。");
        run.DeliveryCorrectionRevision = run.DeliveryTurnRevision = 1;
        run.DeliveryCorrections = [new("first", 1, "恰好 200 条必须分包。每包必须少于 200 条。", DateTime.UtcNow)];
        string? Check(params string[] steps) => InformationDeliveryTemplates.EditorialProblem(Course($$"""
            {"chapters":[{"title":"执行人操作","narration":"先看总数。","steps":{{JsonSerializer.Serialize(steps)}},"basis":["操作说明"]}],
            "openQuestions":[],"appliedCorrections":["first"]}
            """), run);
        var issue = Check("少于 200 条可单包提交。", "恰好 200 条必须分包。", "超过 200 条需分包。", submit, prepare);
        Assert.Contains("第 1 章", issue);
        Assert.Contains("第 4 步", issue);
        Assert.Contains("第 5 步", issue);
        Assert.Contains("提交", issue);
        Assert.Contains("准备", issue);
        Assert.Contains("第 3 步", Check("执行人逐包提交。", "查看审核要求。", "再准备归档包。"));
        Assert.Contains("提交", Check("提交归档包", prepare));
        Assert.Contains("第 1 步", Check("执行人逐包提交归档包。然后准备归档包。"));
        Assert.Contains("提交", Check("提交归档包并记录结果。", prepare));
        Assert.Null(Check("执行人准备归档包。然后逐包提交归档包。"));
        Assert.Null(Check("不要逐包提交，提交前须核对。", prepare));
        Assert.Null(Check("每包必须少于 200 条。", prepare, submit));
        Assert.Null(Check("执行人准备并提交归档包。", "准备下一包。"));
        foreach (var rule in new[] { "允许单包提交。", "提交前需核对总数。", "执行人负责逐包提交归档包。",
                     "不要提交归档包。", "是否逐包提交归档包？", "审核人确认提交数量。", "提交第一包。", "提交数据包。" })
            Assert.Null(Check(rule, prepare));
        foreach (var other in new[] { "执行人已准备好归档包。", "只收集准备归档包的原料。", "准备下一包。",
                     "准备归档包的原始资料。", "准备归档包？", "准备数据包。", "准备归档批。" })
            Assert.Null(Check(submit, other));
        Assert.Null(Check("执行人逐包提交归档包。", "不要准备归档包。"));
        Assert.Null(Check("执行人准备归档包并逐包提交。", "准备下一包。"));
        var page = "<ol><li>" + submit + "</li><li>" + prepare + "</li></ol>";
        Assert.Contains("网页", InformationDeliveryTemplates.EditorialProblem(ActionCourse("核对总数") with { IndexHtml = page }, run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse("核对总数") with
            { IndexHtml = page.Replace("</li><li>", "</li></ol><ol><li>") }, run));
    }

    [Fact]
    public void GroupDecisionUsesTheReplyAndCarriesTheSameUnitToPreflight()
    {
        var run = CutoffRun("少于 80 件可以单批，超过 80 件需要分批。");
        run.DeliveryCorrectionRevision = run.DeliveryTurnRevision = 1;
        run.DeliveryCorrections = [new("first", 1, "恰好 80 件也分批。每批必须少于 80 件。", DateTime.UtcNow)];
        var files = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files;
        using var task = JsonDocument.Parse(Convert.FromBase64String(files.Single(f => f.Path == "brief/task.json").ContentBase64));
        var checks = task.RootElement.GetProperty("input").GetProperty("deliveryCourse").GetProperty("actionChecks");
        Assert.Equal("批", checks.GetProperty("groupUnit").GetString());
        Assert.Contains("分组", InformationDeliveryTemplates.EditorialProblem(ActionCourse("先检查每批都少于80件，再决定是否分批。"), run));
    }

    [Fact]
    public void OriginalExceptionDoesNotRequireTheExecutorToCollectAnotherRecord()
    {
        const string spoken = "若超时，继续完成逐包确认，并取得审核人的明确批准和原因记录。";
        var run = CutoffRun();
        var result = Course($$"""
            {"chapters":[{"title":"综合判断关闭条件","narration":"{{spoken}}","steps":["审核人记录原因。"],"basis":["时限与例外"]}],
             "openQuestions":[],"appliedCorrections":[]}
            """);
        Assert.Contains("取得", InformationDeliveryTemplates.EditorialProblem(result, run));
        Assert.Contains("取得", InformationDeliveryTemplates.EditorialProblem(ActionCourse(OriginalCutoff) with { IndexHtml = $"<p>{spoken}</p>" }, run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse("审核人明确批准并记录原因，执行人随后关闭。"), run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(result,
            CutoffRun(OriginalCutoff + "执行人还应取得审核人的明确批准和原因记录。")));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(result,
            CutoffRun("执行人应在首次提交当天 16:00 前关闭归档任务。超时须主管批准。")));
        Assert.Empty(InformationDeliverySources.ChecksFor(run, ["执行人须取得原因记录。"]).ReasonWriters);
        Assert.Equal(["审核人"], InformationDeliverySources.ChecksFor(run, []).ReasonWriters);
    }

    [Fact]
    public void UnusedPracticeMetadataDoesNotEnterTheNextCourse()
    {
        const string json = """
            {"chapters":[{"practice":[{"decisions":["额外决定"]}]},{"practice":{"question":"怎么关闭？","answer":{"notes":"额外决定"}}}],
            "openQuestions":[],"appliedCorrections":[]}
            """;
        var text = DeliveryCourseContract.ReadableText(InformationDeliveryTemplates.CoursePath, json);
        Assert.NotNull(text);
        Assert.DoesNotContain("额外决定", text);
        using var doc = JsonDocument.Parse(text);
        Assert.Equal("怎么关闭？", doc.RootElement.GetProperty("chapters")[1].GetProperty("practice").GetProperty("question").GetString());
    }

    [Theory]
    [InlineData("资料明确规定了提交顺序与关闭条件，没有要求额外审批。")]
    [InlineData("超时仍须逐包确认，但无需批准。")]
    [InlineData("全部确认后即可关闭，不需要另行批准。")]
    [InlineData("逾期也不必获得批准。")]
    [InlineData("正常提交后，超时关闭无需审批。")]
    [InlineData("超时仍须逐包确认，无需批准即可关闭。")]
    [InlineData("17:00 前关闭无需审批。")]
    public void TimedApprovalCannotBeDeniedInAnotherChapter(string error)
    {
        var run = CutoffRun();
        var speech = Course($$"""
            {"chapters":[{"title":"逐包确认","narration":"{{error}}","steps":["核对确认情况"],"basis":["分工与验收"]},
                        {"title":"时限与例外","narration":"{{OriginalCutoff}}","steps":["核对时限"],"basis":["时限与例外"]}],
             "openQuestions":[],"appliedCorrections":[]}
            """);
        foreach (var product in new[] { speech, ActionCourse(error), ActionCourse(OriginalCutoff) with { IndexHtml = $"<p>{error}</p><p>{OriginalCutoff}</p>" } })
            Assert.Contains("超时审批", InformationDeliveryTemplates.EditorialProblem(product, run));
    }

    [Fact]
    public void TimedApprovalRequiresExplicitApprovalEvidence()
    {
        const string denied = "关闭没有要求额外审批。";
        var run = CutoffRun();
        foreach (var sentence in new[] { "按时关闭无需批准。", "未超时时，没有要求额外审批。", "首次提交当天 16:00 前关闭不需要批准。",
            "超时时是否无需批准？", "并非无需批准。", "不能认为无需批准。", "无需批准新设备。", "已获批准后无需再次审批。", "超时仍要批准，无需额外审批材料。", "无需取得原因记录。" })
            Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(sentence), run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(denied),
            CutoffRun("执行人应在首次提交当天 16:00 前关闭归档任务。超时时仍须由审核人记录原因。")));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(denied),
            CutoffRun("执行人应在首次提交当天 16:00 前关闭归档任务。超时无需批准但须记录原因。")));
        var files = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files;
        using var task = JsonDocument.Parse(Convert.FromBase64String(files.Single(f => f.Path == "brief/task.json").ContentBase64));
        Assert.True(task.RootElement.GetProperty("input").GetProperty("deliveryCourse").GetProperty("actionChecks").GetProperty("timeoutApproval").GetBoolean());
        Assert.True(InformationDeliverySources.ChecksFor(run, [FinalDeadline]).TimeoutApproval);
        Assert.False(InformationDeliverySources.ChecksFor(run, ["超时无须批准。", FinalDeadline]).TimeoutApproval);
        Assert.False(InformationDeliverySources.ChecksFor(run, ["取消超时审批。", FinalDeadline]).TimeoutApproval);
        Assert.True(InformationDeliverySources.ChecksFor(run, ["少于 200 条的两种做法都保留。"]).TimeoutApproval);
        Assert.True(InformationDeliverySources.ChecksFor(run, ["按时关闭无需审批。超时须由审核人批准。"]).TimeoutApproval);
        Assert.True(InformationDeliverySources.ChecksFor(run, ["提交归档包无需审批。", FinalDeadline]).TimeoutApproval);
        Assert.False(InformationDeliverySources.ChecksFor(CutoffRun("只记录原因。"), ["超时须批准吗？"]).TimeoutApproval);
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse("提交归档包无需审批。"),
            CutoffRun("提交归档包无需审批。" + OriginalCutoff)));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse("未超时关闭无需审批。"), run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse("9:00 前关闭无需审批。"), run));
    }

    private const string OriginalCutoff = "执行人应在首次提交当天 16:00 前关闭归档任务。超时时仍要逐包确认，且须由审核人明确批准并记录原因。";

    private static DesignArtifactRun CutoffRun(string source = OriginalCutoff) => new()
    {
        DeliverySessionContainers = true, DeliveryTemplateId = "team-tutorial",
        UploadedSources = [new() { FileName = "操作说明.md", Content = source }],
    };

    [Theory]
    [InlineData("超过首次提交当天 16:00 时，还需审核人明确批准并记录原因。")]
    [InlineData("若超过首次提交当天 16:00，审核人仍要逐包确认，并且审核人须明确批准超时并记录原因。")]
    [InlineData("先核对是否超过首次提交当天 16:00。")]
    [InlineData("迟于16：00后，需要另外批准。")]
    public void ExclusiveCutoffPreservesTheExceptionInEachInstruction(string wrong)
    {
        var run = CutoffRun();
        var ok = ActionCourse(OriginalCutoff);
        var spoken = Course($$"""
            {"chapters":[{"title":"例外","narration":"{{wrong}}","steps":["查时限"],"basis":["操作说明"]}],
             "openQuestions":[],"appliedCorrections":[]}
            """);
        foreach (var result in new[] { ActionCourse(wrong), spoken, ok with { IndexHtml = $"<p>{wrong}</p><p>{OriginalCutoff}</p>" } })
            Assert.Contains("时限", InformationDeliveryTemplates.EditorialProblem(result, run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ok, run));
    }

    [Fact]
    public void ExclusiveCutoffComesFromTheCurrentOriginalEvenWithoutAnAuthorReply()
    {
        var run = CutoffRun("接班人须在 09:30 之前完成交接。逾期后主管须批准并记录原因。");
        var files = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files;
        using var task = JsonDocument.Parse(Convert.FromBase64String(files.Single(f => f.Path == "brief/task.json").ContentBase64));
        var checks = task.RootElement.GetProperty("input").GetProperty("deliveryCourse").GetProperty("actionChecks");
        Assert.Equal("9:30", checks.GetProperty("exceptionCutoff").GetProperty("clock").GetString());
        Assert.Contains("时限", InformationDeliveryTemplates.EditorialProblem(ActionCourse("晚于 9:30 时，主管批准并记录原因。"), run));
    }

    [Theory]
    [InlineData("超时时须由审核人批准并记录原因。")]
    [InlineData("超过 16:00 后是否还需要审核人批准？")]
    [InlineData("达到或超过 16:00 时，须由审核人批准。")]
    [InlineData("16:00 整或超过 16:00 时，审核人批准并记录原因。")]
    [InlineData("不超过 16:00 时，无需批准。", false)]
    [InlineData("超过 16:00 以后可在首页查看其他任务。")]
    [InlineData("超过 16:00 提交另一类申请时需要审批。")]
    [InlineData("超过 18:00 时，须由审核人批准。")]
    public void ExclusiveCutoffOnlyChecksTheExceptionForTheSameTime(string clause, bool preserve = true)
    {
        var run = CutoffRun();
        if (preserve) Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(clause), run));
        else Assert.Contains("时限", InformationDeliveryTemplates.EditorialProblem(ActionCourse(clause), run));
    }

    [Fact]
    public void ExclusiveCutoffDoesNotOverrideAnOpenConflictOrAChangedDecision()
    {
        const string later = "超过 16:00 时，审核人须批准并记录原因。";
        foreach (var text in new[] { "请在 16:00 前关闭任务。", "可在 16:00 或之前关闭。超时时还须批准。",
            OriginalCutoff + "更正，16:00 整不算超时。", OriginalCutoff + "另有规定，17:00 前关闭。", "是否应在 16:00 前关闭？超时时须批准。" })
            Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(later), CutoffRun(text)));
        var run = CutoffRun();
        run.DeliveryCorrections = [new("a", 1, "更正，16:00 整不算超时，以超过 16:00 为准。", DateTime.UtcNow)];
        run.DeliveryTurnRevision = 1;
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(later), run));
        run.DeliveryTurnRevision = 0;
        Assert.Contains("时限", InformationDeliveryTemplates.EditorialProblem(ActionCourse(later), run));
    }

    [Fact]
    public void ExclusiveCutoffKeepsActionsSeparateAndReadsVisibleSourceOnce()
    {
        const string other = "采购申请超过 16:00 时，主管另行批准。";
        const string wrong = "超过 16:00 关闭时，需要审核人批准。";
        var run = CutoffRun("请先确认是否有遗漏。" + OriginalCutoff.Replace("16:00", "<strong>16:00</strong>"));
        Assert.Contains("时限", InformationDeliveryTemplates.EditorialProblem(ActionCourse(wrong), run));
        var distinct = PracticeRun();
        distinct.DeliveryCorrections = [new("first", 1, FinalDeadline + other, DateTime.UtcNow)];
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(other), distinct));
        Assert.Contains("整点", InformationDeliveryTemplates.EditorialProblem(ActionCourse(wrong), distinct));
    }

    [Theory]
    [InlineData("16 ： 00 整不算超时，以超过 16 ： 00 为准。")]
    [InlineData("16 : 00 整不算超时，以超过 16 : 00 为准。")]
    public void ExclusiveCutoffNormalizesCorrectionsBeforeAuthoringAndOnReturn(string decision)
    {
        var run = CutoffRun();
        run.DeliveryCorrections = [new("first", 1, decision, DateTime.UtcNow)];
        run.DeliveryTurnRevision = 1;
        Assert.Null(InformationDeliverySources.ChecksFor(run, [decision]).ExceptionCutoff);
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse("超过 16:00 时，审核人须批准并记录原因。"), run));
    }

    private const string FinalDeadline = "恰好 200 条也要分包，每包必须少于 200 条。少于 200 条可以单包，也允许分包。执行人逐包提交，审核人必须逐包明确确认。必须全部确认后由执行人关闭任务。关闭时限以首次提交当天 16:00 前为准，16:00 整也算超时，不采用第二个工作日的说法。超时仍须逐包确认，还须由审核人明确批准并记录原因。";

    [Theory]
    [InlineData("任务超过首次提交当天 16:00 关闭时，审核人还须明确批准并记录原因。", "整点")]
    [InlineData("执行人仍须等待审核人逐包明确确认，并取得审核人的明确批准与原因记录。", "取得")]
    public void EachInstructionMustStandAloneAfterTheAuthorDecides(string text, string issue)
    {
        var run = PracticeRun();
        run.DeliveryCorrections = [new("first", 1, FinalDeadline, DateTime.UtcNow)];
        var checks = InformationDeliverySources.ChecksFor(run, [FinalDeadline]);
        Assert.Equal(new InformationDeliverySources.Deadline("关闭", "16:00"), Assert.Single(checks.Deadlines));
        Assert.Equal("审核人", Assert.Single(checks.ReasonWriters));
        var valid = ActionCourse("执行人在 16:00 整或之后关闭任务时，审核人还须明确批准并记录原因。");
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(valid, run));
        var spoken = Course($$"""
            {"chapters":[{"title":"审核","narration":"{{text}}","steps":["核对"],"basis":["分工"]},
                         {"title":"时限","narration":"{{FinalDeadline}}","steps":["核对"],"basis":["作者裁定"]}],
             "openQuestions":[],"appliedCorrections":["first"]}
            """);
        foreach (var result in new[] { ActionCourse(text), spoken, valid with { IndexHtml = $"<p>{text}</p>" } })
            Assert.Contains(issue, InformationDeliveryTemplates.EditorialProblem(result, run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(valid with { IndexHtml = $"<p hidden>{text}</p>" }, run));
    }

    [Theory]
    [InlineData("执行人应如何提交，审核人如何确认，任务何时由谁关闭？", "所有归档包都得到确认后，执行人关闭任务。", false)]
    [InlineData("何时关闭？", "当天 18:00 之前。", false)]
    [InlineData("任务何时由谁关闭？", "逐包确认后由执行人在首次提交当天 16:00 前关闭。", true)]
    [InlineData("审核人什么时候确认？", "逐包明确确认。", true)]
    [InlineData("关闭时间是 16:00 前还是第二个工作日，何时关闭？", "全部确认后。", false)]
    [InlineData("何时关闭？", "关闭时限：16:00 前。", true)]
    [InlineData("只讨论先后顺序，执行人何时才能关闭？", "全部确认后。", true)]
    [InlineData("谁来关闭？", "执行人。", true)]
    [InlineData("已经超时后何时才能关闭？", "逐包确认且审核人批准并记因后。", true)]
    public void AnswerAnExplicitTimeQuestionLocally(string question, string answer, bool allowed)
    {
        var run = PracticeRun();
        run.DeliveryCorrections = [new("first", 1, FinalDeadline, DateTime.UtcNow)];
        var result = Course($$"""
            {"chapters":[{"title":"条件","narration":"{{FinalDeadline}}","steps":["核对"],"basis":["作者裁定"],
                 "practice":{"question":"{{question}}","answer":"{{answer}}"} }],
             "openQuestions":[],"appliedCorrections":["first"]}
            """);
        var error = InformationDeliveryTemplates.EditorialProblem(result, run);
        if (allowed) Assert.Null(error);
        else Assert.Contains("练习时限", error);
    }

    [Fact]
    public void ActionBoundariesApplyOnlyToTheDecidedTimeAndRole()
    {
        var run = PracticeRun();
        const string rule = "提交时限为 9:30 前，9:30 整算超时。超时由审核人明确批准并记录原因。";
        const string wrong = "超过当天 09：30 提交时，审核人需批准。";
        const string obtain = "执行人还须取得原因记录。";
        run.DeliveryCorrections = [new("first", 1, rule, DateTime.UtcNow), new("future", 2, obtain, DateTime.UtcNow)];
        Assert.Contains("整点", InformationDeliveryTemplates.EditorialProblem(ActionCourse(wrong), run));
        Assert.Contains("取得", InformationDeliveryTemplates.EditorialProblem(ActionCourse(obtain), run));
        foreach (var ok in new[] { "9:30 整或超过 9:30 提交时，审核人仍须批准。", "超过 9:30 关闭时，审核人需批准。", "超过 10:30 提交时，需批准。",
                     "不超过 9:30 提交的人数。", "执行人无需取得原因记录。", "执行人取得批准，审核人记录原因。" })
            Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(ok), run));
        run.DeliveryTurnRevision = 2;
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(obtain), run));
        run.DeliveryCorrections = [new("first", 1, "只有超过 9:30 提交时才算超时。", DateTime.UtcNow)];
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(wrong), run));
    }

    [Fact]
    public void ANewDecisionCanWithdrawAnEarlierBoundaryOrReceipt()
    {
        var run = PracticeRun();
        var wrong = ActionCourse("超过 16:00 关闭时，审核人还须批准。");
        run.DeliveryCorrections = [new("first", 1, FinalDeadline + "执行人应取得原因记录。", DateTime.UtcNow)];
        Assert.Contains("整点", InformationDeliveryTemplates.EditorialProblem(wrong, run));
        run.DeliveryCorrections.Add(new("later", 2, "16:00 整不算超时，只有超过 16:00 关闭才算超时。执行人无需另行取得原因记录。", DateTime.UtcNow));
        run.DeliveryTurnRevision = 2;
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(wrong, run));
        Assert.Contains("取得", InformationDeliveryTemplates.EditorialProblem(ActionCourse("执行人还须取得原因记录。"), run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse("执行人无需向审核人取得原因记录。"), run));
        run.DeliveryTurnRevision = 1;
        Assert.Contains("整点", InformationDeliveryTemplates.EditorialProblem(wrong, run));
        run.DeliveryCorrections = [new("first", 1, FinalDeadline, DateTime.UtcNow)];
        Assert.Contains("记录人", InformationDeliveryTemplates.EditorialProblem(ActionCourse("任务超时由执行人记录原因。"), run));
        run.KnowledgeReferences[0].Content += "执行人还须取得原因记录。";
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse("执行人还须取得原因记录。"), run));
    }

    [Theory]
    [InlineData("执行人无需另行取得原因记录。")]
    [InlineData("执行人不需要取得原因记录。")]
    [InlineData("16:00 整或超过 16:00 关闭时，审核人仍须批准。")]
    [InlineData("已被作者裁定替代的原文：超过 16:00 关闭时需批准。")]
    [InlineData("是否只有超过 16:00 关闭才算超时？请先想一想。参考答案是，不是，16:00 整也算超时。")]
    public void QuestionOrNegativeIsNotAnInstruction(string text)
    {
        var run = PracticeRun();
        run.DeliveryCorrections = [new("first", 1, FinalDeadline, DateTime.UtcNow)];
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(text), run));
    }

    [Fact]
    public void ADeadlineAndAnObligationToRecordReasonsDoNotCreateATimeLog()
    {
        var run = PracticeRun();
        run.KnowledgeReferences[0].Content = "归档任务必须在首次提交当天 16:00 前关闭。";
        run.DeliveryCorrections = [new("first", 1, "超时仍须逐包确认，还须由审核人明确批准并记录原因。", DateTime.UtcNow)];
        const string step = "执行人与审核人记录首次提交时间。";
        var course = ActionCourse(step);
        run.Instruction = step;
        run.DeliveryCorrections.Add(new("later", 2, step, DateTime.UtcNow));
        Assert.Contains("记录", InformationDeliveryTemplates.EditorialProblem(course, run));
        foreach (var valid in new[] { "审核人批准并记录原因。", "查看已记录的首次提交时间。", "无需记录提交时间。", "执行人核对首次提交时间。" })
            Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse(valid), run));
        run.DeliveryTurnRevision = 2;
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(course, run));
        run.DeliveryTurnRevision = 1;
        run.KnowledgeReferences[0].Content += "双方登记首次提交的时刻。";
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(course, run));
    }

    [Theory]
    [InlineData("<p>《操作说明》：少于 200 条可单包；作者裁定：恰好 200 条也要分包；超过 200 条需分包。</p>")]
    [InlineData("<p>作者<strong>裁定</strong>：超过 200 条需分包。</p>")]
    public void AttributeTheSpecificClauseInVisibleText(string html)
    {
        var run = PracticeRun();
        Assert.Contains("作者裁定", InformationDeliveryTemplates.EditorialProblem(ActionCourse("核对数量。") with { IndexHtml = html }, run));
    }

    [Fact]
    public void InlineAttributionInALessonDoesNotRequireAnHtmlLabel()
    {
        var run = PracticeRun();
        Assert.Contains("作者裁定", InformationDeliveryTemplates.EditorialProblem(
            ActionCourse("作者裁定：恰好 200 条需要分包；超过 200 条需分包。"), run));
    }

    [Fact]
    public void StandaloneOriginalCardSeparatesAuthorOnlyDutyFromOriginalDeadline()
    {
        var run = PracticeRun();
        run.KnowledgeReferences[0].Content = "# 归档要求\n归档任务必须在首次提交当天 16:00 前关闭。";
        const string answer = "必须全部确认后由执行人关闭任务。";
        run.DeliveryCorrections = [new("first", 1, answer, DateTime.UtcNow)];
        const string claim = "全部归档包确认后，执行人必须在首次提交当天 16:00 前关闭归档任务。";
        string? Check(string body, string extra = "", string label = "《归档要求》") =>
            InformationDeliveryTemplates.EditorialProblem(ActionCourse("核对时限。") with
            {
                IndexHtml = $"<article><div>当天 16:00 前</div><span>{label}</span><p>{body}</p>{extra}</article>"
                    + "<article><span>作者裁定</span><p>这是另一张卡。</p></article>"
            }, run);
        Assert.Contains("作者补答", Check(claim));
        Assert.Contains("作者补答", Check(claim, "<span hidden>作者裁定</span>"));
        Assert.Contains("作者补答", Check(claim, label: "《归档要求》·关闭时限"));
        Assert.Contains("作者补答", Check(claim, label: "归档要求 · 关闭时限"));
        Assert.Contains("作者补答", Check(claim, label: "《归档要求》<i hidden>作者裁定</i>"));
        Assert.Contains("作者补答", Check("全部确认后由执行人关闭任务，未确认则继续等待。"));
        Assert.Null(Check(claim, "<p>上述关闭职责依据作者裁定。</p>"));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(ActionCourse("核对时限。") with
        {
            IndexHtml = $"<div style='display:none'><article><span>《归档要求》</span><p>{claim}</p></article></div><p>核对时限</p>"
        }, run));
        Assert.Null(Check(claim, "<span>作者裁定</span>"));
        Assert.Null(Check(claim, label: "《归档要求》与作者裁定"));
        Assert.Null(Check("归档任务在首次提交当天 16:00 前关闭。"));
        Assert.Null(Check("全部确认后，执行人提交说明。"));
        Assert.Null(Check("审核人全部确认后，管理员关闭任务。"));
        Assert.Null(Check("全部确认后，执行人关闭任务吗？"));
        run.KnowledgeReferences[0].Content += answer;
        Assert.Null(Check(claim));
    }

    [Theory]
    [InlineData("p", "全部确认后由执行人关闭任务。")]
    [InlineData("span", "全部归档包确认后仍由执行人关闭任务。")]
    [InlineData("h4", "全部归档包确认后，仍然由执行人关闭任务。")]
    [InlineData("p", "发生超时，审核人仍须逐包确认，还须明确批准并记录原因。")]
    [InlineData("cite", "若逾期，审核人必须记录原因。")]
    [InlineData("strong", "超时仍须由审核人批准。")]
    [InlineData("p", "16:00 整尚未关闭即算超时，审核人须明确批准并记录原因。")]
    [InlineData("p", "超时不免除逐包确认，审核人还须明确批准并记录原因。")]
    [InlineData("p", "发生超时，审核人须明确批准；记录原因。")]
    [InlineData("p", "这是当前采用的原文时限。发生超时，审核人仍须逐包确认，还须明确批准并记录原因；全部归档包确认后仍由执行人关闭任务。")]
    public void OriginalOnlyCardChecksEachContributedDuty(string tag, string instruction)
    {
        var run = PracticeRun();
        run.KnowledgeReferences[0].Content = "# 归档要求\n## 关闭时限\n归档任务必须在首次提交当天 16:00 前关闭。";
        run.DeliveryCorrections = [new("first", 1, FinalDeadline, DateTime.UtcNow)];
        string? Check(string text, string credit = "", string title = "《归档要求》· 关闭时限") =>
            InformationDeliveryTemplates.EditorialProblem(ActionCourse("核对时限。") with
            {
                IndexHtml = $"<article><{tag}>{title}</{tag}><h3>首次提交当天 16:00 前</h3><p>{text}</p>{credit}</article>"
                    + "<aside>作者裁定</aside>"
            }, run);
        Assert.Contains("作者补答", Check(instruction));
        Assert.Contains("作者补答", Check(instruction, "<p hidden>作者裁定</p>"));
        Assert.Contains("作者补答", Check(instruction, "<p>作者裁定未涉及此项。</p>"));
        Assert.Contains("作者补答", Check(instruction, "<p>作者裁定未规定此项。</p>"));
        Assert.Null(Check("作者裁定：" + instruction + "全部确认后由谁关闭任务？"));
        Assert.Null(Check("审核人对未超时的任务记录原因。"));
        Assert.Null(Check("审核人尚未批准超时的任务。"));
        Assert.Null(Check(instruction, "<p>作者裁定：本卡的分工来自补答。</p>"));
        Assert.Null(Check(instruction, "<p>替代裁定：本卡的分工来自补答。</p>"));
        Assert.Null(Check(instruction, title: "《归档要求》·关闭时限是原来的依据，请对照。"));
        Assert.Null(Check(instruction, title: "归档要求 · 操作版"));
        Assert.Contains("作者补答", Check(instruction, title: "归档要求 · 关闭时限"));
        Assert.Null(Check("逾期时，审核人是否须批准并记录原因？"));
        Assert.Null(Check("超时时主管明确批准并记录原因。"));
        Assert.Null(Check("逾期后审核人仍须逐包确认。"));
        run.KnowledgeReferences[0].Content += FinalDeadline;
        Assert.Null(Check(instruction));
    }

    [Fact]
    public void StandaloneOriginalCardReceivesOnlyActiveReplyDuties()
    {
        var run = PracticeRun();
        run.DeliveryCorrections = [new("first", 1, "复核后由值班员提交材料。", DateTime.UtcNow)];
        var files = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files;
        using var task = JsonDocument.Parse(Convert.FromBase64String(files.Single(f => f.Path == "brief/task.json").ContentBase64));
        var input = task.RootElement.GetProperty("input");
        var duty = Assert.Single(input.GetProperty("deliveryCourse").GetProperty("replyOnlyDuties").EnumerateArray());
        Assert.Equal("复核", duty.GetProperty("after").GetString());
        Assert.Equal("值班员", duty.GetProperty("role").GetString());
        Assert.Equal("提交", duty.GetProperty("action").GetString());
        run.KnowledgeReferences[0].Content = "复核后由值班员提交交接单。";
        run.DeliveryCorrections = [new("first", 1, "复核后由值班员提交事故报告。", DateTime.UtcNow)];
        string? Check(string target) => InformationDeliveryTemplates.EditorialProblem(ActionCourse("按要求提交。") with
            { IndexHtml = $"<article><span>《归档要求》</span><p>复核后由值班员提交{target}。</p></article>" }, run);
        Assert.Null(Check("交接单"));
        Assert.Contains("作者补答", Check("事故报告"));
        run.DeliveryCorrections.Add(new("later", 2, "批准后由主管交付。", DateTime.UtcNow));
        run.DeliveryCorrectionRevision = 2;
        var page = ActionCourse("核对分工。") with
            { IndexHtml = "<article><span>《归档要求》</span><p>批准后由主管交付。</p></article>" };
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(page, run));
        run.DeliveryTurnRevision = 2;
        Assert.Contains("作者补答", InformationDeliveryTemplates.EditorialProblem(page, run));
    }

    [Fact]
    public void IsolatedRuleCardGetsSourceOnlyConditionsForTheActiveReply()
    {
        var run = PracticeRun();
        run.DeliveryCorrections = [
            new("first", 1, "恰好 200 条也要分包。少于 200 条时可以单包。", DateTime.UtcNow)];
        var files = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files;
        using var task = JsonDocument.Parse(Convert.FromBase64String(files.Single(f => f.Path == "brief/task.json").ContentBase64));
        var input = task.RootElement.GetProperty("input");
        var limits = input.GetProperty("deliveryCourse").GetProperty("sourceOnlyLimits");
        Assert.Equal("超过200条", Assert.Single(limits.EnumerateArray()).GetString());
        Assert.Contains("sourceOnlyLimits", input.GetProperty("userSupplied").GetProperty("instruction").GetString());

        // 建包后才收到第二条，不能提前改变第一轮交回时的署名。
        run.DeliveryCorrections.Add(new("later", 2, "超过 200 条时分包。", DateTime.UtcNow));
        run.DeliveryCorrectionRevision = 2;
        var page = ActionCourse("按数量提交") with
            { IndexHtml = "<article><p>超过200条需分包。</p><span>作者裁定</span></article>" };
        Assert.Contains("作者裁定", InformationDeliveryTemplates.EditorialProblem(page, run));
        run.DeliveryTurnRevision = 2;
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(page, run));
    }

    [Theory]
    [InlineData("<span>归档要求 · 提交数量</span>", true)]
    [InlineData("<span>归档说明 · 提交数量</span>", false)]
    [InlineData("<cite style='display:none'>《归档要求》</cite>", false)]
    [InlineData("<cite hidden>《归档要求》</cite>", false)]
    [InlineData("<cite>《归档要求》</cite>", true)]
    public void IsolatedRuleCardChecksVisibleJointSource(string citation, bool allowed)
    {
        var run = PracticeRun();
        run.KnowledgeReferences[0].Title = "要求.md";
        run.KnowledgeReferences[0].Content = "# 归档要求\n## 提交数量\n" + run.KnowledgeReferences[0].Content;
        var result = ActionCourse("核对数量。") with
            { IndexHtml = $"<article><h3>数量</h3><p>超过200条需分包。</p>{citation}<span>作者裁定</span></article>" };
        Assert.Equal(allowed, InformationDeliveryTemplates.EditorialProblem(result, run) == null);
    }

    [Fact]
    public void SectionCreditAppliesSeparatelyToEachSummaryCard()
    {
        var run = PracticeRun();
        run.DeliveryCorrections = [new("first", 1, "恰好 200 条也要分包，每包必须少于 200 条。", DateTime.UtcNow)];
        string? Check(string html) => InformationDeliveryTemplates.EditorialProblem(
            ActionCourse("判断数量。") with { IndexHtml = html }, run);
        const string header = "<div><p>作者裁定</p><h2>两项执行缺口均已解决</h2></div>";
        const string cite = "<cite>《归档要求》提交数量</cite>";
        const string claim = "<p>每包必须少于 200 条。提交总数正好为 200 条或超过 200 条时必须分包。</p>";
        const string card = "<article><strong>每包上限与等量边界</strong>" + claim + "</article>";
        const string html = "<section><div>" + header + "<div><article>" + cite + "</article>" + card + "</div></div></section>";
        Assert.Contains("作者裁定", Check(html));
        var asDiv = html.Replace("article", "div");
        Assert.Contains("作者裁定", Check(asDiv));
        Assert.Contains("作者裁定", Check(asDiv.Replace(cite, "<h3>处理时限</h3>" + cite)));
        Assert.Contains("作者裁定", Check(html.Replace(claim, claim + "<ul><li>逐包提交。</li></ul>")));
        Assert.Contains("作者裁定", Check(html.Replace("每包上限与等量边界", "资料提交")));
        Assert.Contains("作者裁定", Check(html.Replace(claim, "<div>" + claim + "</div><div>" + cite + "</div>")));
        Assert.Contains("作者裁定", Check(html.Replace(claim, claim + "<div hidden>" + cite + "</div>")));
        Assert.Null(Check(html.Replace(claim, "<div>" + claim + "</div>" + cite)));
        Assert.Null(Check(html.Replace(claim, claim + "<div>" + cite + "</div>")));
        Assert.Null(Check(html.Replace(claim, "<blockquote>超过 200 条需分包。</blockquote>" + cite)));
        Assert.Null(Check(html.Replace(card, "<h2>另一个主题</h2>" + card)));
        Assert.Contains("作者裁定", Check(html.Replace(claim, claim + "<cite hidden>《归档要求》</cite>")));
        Assert.Contains("作者裁定", Check("<section><h2>作者补答</h2>" + card + "</section>"));
        Assert.Null(Check(html.Replace(claim, claim + cite)));
        Assert.Null(Check(html.Replace("作者裁定", "执行摘要")));
        Assert.Null(Check(html.Replace("作者裁定", "作者裁定仅补充等号边界")));
        Assert.Null(Check(html.Replace("<p>作者", "<p hidden>作者")));
        Assert.Null(Check(html.Replace("或超过 200 条", "")));
        Assert.Null(Check("<section>" + header + "</section>" + card));
        Assert.Null(Check("<section>" + card + header + "</section>"));
        Assert.Null(Check("<section>" + header + "<section><h2>资料摘录</h2>" + card + "</section></section>"));
        run.DeliveryCorrections = [new("first", 1, "超过 200 条必须分包，每包少于 200 条。", DateTime.UtcNow)];
        Assert.Null(Check(html));
    }

    [Fact]
    public void IsolatedRuleCardCanCiteAnOriginalTitleWithoutAnAlias()
    {
        var run = PracticeRun();
        run.KnowledgeReferences[0].Content = "# 归档要求\n## 提交数量\n" + run.KnowledgeReferences[0].Content;
        var result = ActionCourse("核对数量。") with
            { IndexHtml = "<article><h3>数量</h3><p>超过200条需分包。</p><span>归档要求 · 提交数量</span><span>作者裁定</span></article>" };
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(result, run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(result with
            { IndexHtml = "<article><h3>归档要求 · 提交数量</h3><p>超过200条需分包。</p><cite>作者裁定</cite></article>" }, run));
        var files = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files;
        using var task = JsonDocument.Parse(Convert.FromBase64String(files.Single(f => f.Path == "brief/task.json").ContentBase64));
        var input = task.RootElement.GetProperty("input").GetProperty("deliveryCourse");
        Assert.Empty(input.GetProperty("sourceNames").EnumerateArray());
        Assert.Equal("归档要求", Assert.Single(input.GetProperty("sourceTitles").EnumerateArray()).GetString());
    }

    [Theory]
    [InlineData("strong", "作者裁定已明确执行规则")]
    [InlineData("cite", "作者补答规定了以下要求")]
    [InlineData("h3", "作者裁定已确认处理方式")]
    [InlineData("span", "作者裁定：")]
    public void RuleCreditIncludesAffirmativeHeadingsButNotAdjacentOrQualifiedText(string tag, string heading)
    {
        var run = PracticeRun();
        run.DeliveryCorrections = [new("first", 1, "恰好 200 条也要分包。", DateTime.UtcNow)];
        string? Check(string html) => InformationDeliveryTemplates.EditorialProblem(
            ActionCourse("核对数量。") with { IndexHtml = html }, run);
        const string claim = "<p>恰好 200 条必须分包。归档条目总数超过 200 条时必须分包。</p>";
        const string original = "<cite>《操作说明》提交数量</cite>";
        var card = $"<aside><{tag}>{heading}</{tag}>{claim}</aside>";
        Assert.Contains("作者裁定", Check(card + original));
        Assert.Contains("作者裁定", Check(card.Replace(heading, heading + "<span aria-hidden='true'>›</span>")));
        Assert.Contains("作者裁定", Check(card.Replace(claim, claim + "<p style='display:none'>《归档要求》</p>")));
        Assert.Null(Check(card.Replace("<aside>", "<aside style='display:none'>") + "<span>作者裁定</span>"));
        Assert.Null(Check(card.Replace(claim, claim + original)));
        Assert.Null(Check(card.Replace(claim, "<p>恰好 200 条必须分包。</p>") + claim));
        Assert.Null(Check(card.Replace(heading, "作者裁定仅补充等号边界")));
        Assert.Null(Check(card.Replace(heading, "作者裁定未涉及以下规则")));
        Assert.Null(Check(card.Replace(heading, "作者裁定明确的每包上限。")));
        Assert.Null(Check(card.Replace($"<{tag}>", $"<{tag} hidden>")));
    }

    [Theory]
    [InlineData("article")]
    [InlineData("figure")]
    [InlineData("blockquote")]
    [InlineData("section")]
    [InlineData("div")]
    public void IsolatedRuleCardChecksItsOwnSourceRegardlessOfItsHeading(string tag)
    {
        var run = PracticeRun();
        string? Issue(string html) => InformationDeliveryTemplates.EditorialProblem(
            ActionCourse("核对数量。") with { IndexHtml = html }, run);
        var card = $"<{tag}><h3>数量与每包上限</h3><p>恰好 200 条或超过 200 条必须分包。</p><span>作者裁定</span></{tag}>";
        const string source = "<cite>《归档要求》</cite>";
        Assert.Contains("作者裁定", Issue(card + source));
        Assert.Null(Issue(card.Replace("<span>", source + "<span>")));
        Assert.Null(Issue(card.Replace("<span>", "<span hidden>")));
        Assert.Null(Issue(card.Replace("或超过 200 条", "")));
        Assert.Null(Issue("<article><h3>两个来源</h3><p>超过200条需分包。</p><p>恰好200条需分包。<span>作者裁定</span></p></article>"));
    }

    [Theory]
    [InlineData("<div><b>恰好 200 条必须分包。超过 200 条需分包。每包必须少于 200 条。</b><span>作者裁定</span></div>")]
    [InlineData("<li><cite>作者裁定</cite><br>少于 200 条可以单包，也允许分包。恰好 200 条和超过 200 条都必须分包，每包必须少于 200 条。</li>")]
    [InlineData("<li><span class=\"step-number\">02</span><span>作者裁定：恰好 200 条也要分包；超过 200 条需分包。</span></li>")]
    [InlineData("<li>作者裁定：恰好 200 条也要分包；<em>超过</em> 200 条需分包。</li>")]
    [InlineData("<p>作者裁定: 大于 200 条需分包。</p>")]
    [InlineData("<section><p>原文有明确规定。</p><p><strong>作者裁定：超过 200 条需分包。</strong></p></section>")]
    public void ASourceOnlyConditionCannotBeAttributedSolelyToAnAuthorReply(string block)
    {
        var run = PracticeRun();
        run.DeliveryCorrections = [new("first", 1, "恰好 200 条也要分包，每包必须少于 200 条。少于 200 条可以单包，也允许分包。", DateTime.UtcNow)];
        var result = ActionCourse("核对提交数量。") with { IndexHtml = block };
        Assert.Contains("作者裁定", InformationDeliveryTemplates.EditorialProblem(result, run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(result with
            { IndexHtml = block.Replace("作者裁定", "《操作说明》提交数量及作者裁定") }, run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(result with
            { IndexHtml = "<p>超过 200 条需分包。</p><p><cite>作者裁定</cite>恰好 200 条也要分包。</p>" }, run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(result with
            { IndexHtml = "<p><cite>归档操作说明·提交数量</cite>超过 200 条需分包。<strong>作者裁定</strong>恰好 200 条也要分包。</p>" }, run));
        foreach (var permitted in new[]
        {
            "<li>作者裁定：恰好 200 条也要分包；超过 200 条需分包（《操作说明》提交数量）。</li>",
            "<p>作者裁定：恰好 200 条也要分包。原文：超过 200 条需分包。</p>",
            "<p>《操作说明》及作者裁定：恰好 200 条也要分包；超过 200 条需分包。</p>",
            "<p>作者裁定：恰好 200 条也要分包；《操作说明》提交数量：超过 200 条需分包。</p>",
            "<li>作者裁定：恰好 200 条也要分包。<span hidden>超过 200 条需分包。</span></li>",
            "<p>超过 200 条需分包。<strong>作者裁定：</strong>恰好 200 条也要分包。</p>",
            "<p>超过 200 条需分包。作者裁定：恰好 200 条也要分包。</p>",
            "<p>作者裁定：恰好 200 条也要分包。</p><p>超过 200 条需分包。</p>",
        })
            Assert.Null(InformationDeliveryTemplates.EditorialProblem(result with { IndexHtml = permitted }, run));
        run.DeliveryCorrections.Add(new("latest", 2, "超过 200 条时分包。", DateTime.UtcNow));
        Assert.NotNull(InformationDeliveryTemplates.EditorialProblem(result, run));
        run.DeliveryTurnRevision = 2;
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(result, run));
    }

    [Fact]
    public void CheckTheSpecificActionRatherThanThePresenceOfAClockOrRecord()
    {
        var path = Path.Combine(AppContext.BaseDirectory, "Services", "delivery-time-steps.json");
        using var cases = JsonDocument.Parse(File.ReadAllText(path));
        foreach (var item in cases.RootElement.EnumerateArray())
        {
            var run = PracticeRun();
            run.KnowledgeReferences[0].Content += "首次提交当天关闭。" + item.GetProperty("source").GetString();
            run.DeliveryCorrections = [new("first", 1, "超时须审核人批准并记录原因。", DateTime.UtcNow)];
            var step = item.GetProperty("step").GetString()!;
            var failure = InformationDeliveryTemplates.EditorialProblem(ActionCourse(step), run);
            Assert.True((failure == null) == item.GetProperty("allowed").GetBoolean(), step);
        }
    }

    [Theory]
    [InlineData("<p><strong>作者裁定：</strong>超过&nbsp;200&nbsp;条需分包。</p>")]
    [InlineData("<div><p>超过 200 条需分包。</p><span>作者裁定</span></div>")]
    public void AnEquivalentStrictComparisonIsNotAnInclusiveOne(string block)
    {
        var run = PracticeRun();
        var result = ActionCourse("阅读说明。") with { IndexHtml = block };
        run.DeliveryCorrections = [new("first", 1, "不超过 200 条视为一组。", DateTime.UtcNow)];
        Assert.Contains("作者裁定", InformationDeliveryTemplates.EditorialProblem(result, run));
        run.DeliveryCorrections = [new("first", 1, "大于 200 条需分包。", DateTime.UtcNow)];
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(result, run));
    }

    [Fact]
    public void ReaderAndAuthorShareTheSameCourseWithoutOutOfContractDecisions()
    {
        const string extra = """
            {"decisions":["作者裁定：超过 200 条必须分包。"],"sources":["额外署名"],"chapters":[
              {"title":"提交","narration":"超过 200 条需分包。","steps":["确认总数"],"basis":["操作说明"],
               "practice":{"question":"何时分包？","answer":"超过 200 条。","decisions":["无据"]},"summary":"无据"}],
             "openQuestions":[],"appliedCorrections":["a","b"]}
            """;
        var file = DesignArtifactWorkspaceContract.ToFile(InformationDeliveryTemplates.CoursePath,
            "application/json", Encoding.UTF8.GetBytes(extra));
        var text = DeliveryCourseContract.ReadableText(file);
        Assert.NotNull(text);
        Assert.Equal(text, DeliveryCourseContract.ReadableText(file.Path, extra));
        Assert.Equal(text, DeliveryCourseContract.ReadableText(file.Path, text));
        Assert.DoesNotContain("作者裁定", text);
        Assert.DoesNotContain("无据", text);
        Assert.DoesNotContain("额外署名", text);
        using var doc = JsonDocument.Parse(text);
        Assert.Equal(3, doc.RootElement.EnumerateObject().Count());
        Assert.Equal("超过 200 条。", doc.RootElement.GetProperty("chapters")[0].GetProperty("practice").GetProperty("answer").GetString());
        Assert.Equal("[\"a\",\"b\"]", doc.RootElement.GetProperty("appliedCorrections").GetRawText());
        Assert.Same(PracticeCourse, DeliveryCourseContract.ReadableText(file.Path, PracticeCourse));
        Assert.Same(extra, DeliveryCourseContract.ReadableText("index.html", extra));
        Assert.Null(DeliveryCourseContract.ReadableText(file.Path, "{"));
        Assert.Null(DeliveryCourseContract.ReadableText(file.Path, "null"));
        Assert.Null(DeliveryCourseContract.ReadableText(null));
        Assert.Same(file, DeliveryCourseContract.ForRevision(file));
    }

    [Fact]
    public void RevisionUsesTheConfirmedCourseAndNotAnExtraModelDecision()
    {
        const string json = """
            {
              "decisions":["作者裁定 1：恰好为 200 条或超过 200 条时，执行人必须分包。"],
              "summary":"超时时，逐包确认仍然有效。",
              "chapters":[{"title":"条件判断","narration":"每包少于 200 条。",
                "steps":["先确认总数。"],"basis":["原文：超过 200 条需分包。","作者裁定：恰好 200 条也要分包。"],
                "decisions":["重复归因"],"practice":{"question":"如何分包？","answer":"每包少于 200 条。","notes":"未确认"}}],
              "openQuestions":["谁负责关闭？"],"appliedCorrections":["first"]
            }
            """;
        var saved = DesignArtifactWorkspaceContract.ToFile("current/assets/delivery.json", "application/json", Encoding.UTF8.GetBytes(json));
        var run = PracticeRun();
        var copy = DesignArtifactWorkspaceContract.BuildInputPackage(run, null, [saved]).Files.Single(f => f.Path == saved.Path);
        using var course = JsonDocument.Parse(Convert.FromBase64String(copy.ContentBase64));
        var root = course.RootElement;
        Assert.False(root.TryGetProperty("decisions", out _));
        Assert.False(root.TryGetProperty("summary", out _));
        var chapter = root.GetProperty("chapters")[0];
        Assert.False(chapter.TryGetProperty("decisions", out _));
        Assert.Equal("原文：超过 200 条需分包。", chapter.GetProperty("basis")[0].GetString());
        Assert.Equal("作者裁定：恰好 200 条也要分包。", chapter.GetProperty("basis")[1].GetString());
        Assert.False(chapter.GetProperty("practice").TryGetProperty("notes", out _));
        Assert.Equal("每包少于 200 条。", chapter.GetProperty("practice").GetProperty("answer").GetString());
        Assert.Equal("谁负责关闭？", root.GetProperty("openQuestions")[0].GetString());
        Assert.Equal("first", root.GetProperty("appliedCorrections")[0].GetString());
        Assert.Equal(json, Encoding.UTF8.GetString(Convert.FromBase64String(saved.ContentBase64)));
        Assert.Equal("frozen", run.DeliveryCheckpoint!.PackageSha256);
    }

    [Fact]
    public void ResumeDoesNotSeedAnUnverifiedExampleOrDropAnyOriginalMaterial()
    {
        var run = PracticeRun();
        var first = DesignArtifactWorkspaceContract.ToFile("current/assets/delivery.json", "application/json", Encoding.UTF8.GetBytes(PracticeCourse));
        const string html = "<html><body>提交数量</body></html>";
        var page = DesignArtifactWorkspaceContract.ToFile("current/index.html", "text/html", Encoding.UTF8.GetBytes(html));
        var package = DesignArtifactWorkspaceContract.BuildInputPackage(run, html, [page, first]);
        var copy = package.Files.Single(f => f.Path == first.Path);
        Assert.NotEqual(first.Sha256, copy.Sha256);
        var bytes = Convert.FromBase64String(copy.ContentBase64);
        Assert.Equal(bytes.Length, copy.Size);
        Assert.Equal(DesignArtifactWorkspaceContract.ToFile(copy.Path, copy.MediaType, bytes), copy);
        using var course = JsonDocument.Parse(bytes);
        var chapters = course.RootElement.GetProperty("chapters");
        Assert.False(chapters[0].TryGetProperty("practice", out _));
        Assert.Equal("查原文。", chapters[0].GetProperty("narration").GetString());
        Assert.Equal("超过 200 条需分包。", chapters[1].GetProperty("practice").GetProperty("answer").GetString());
        Assert.Equal("由谁确认？", course.RootElement.GetProperty("openQuestions")[0].GetString());
        Assert.Equal("first", course.RootElement.GetProperty("appliedCorrections")[0].GetString());
        Assert.Contains(page, package.Files);
        Assert.Equal(PracticeCourse, Encoding.UTF8.GetString(Convert.FromBase64String(first.ContentBase64)));
        Assert.Equal("frozen", run.DeliveryCheckpoint!.PackageSha256);
        Assert.Equal(2, package.Files.Count(f => f.Path.StartsWith("knowledge/")));
        Assert.All(package.Files.Where(f => f.Path.StartsWith("knowledge/")), file =>
            Assert.DoesNotContain("199", Encoding.UTF8.GetString(Convert.FromBase64String(file.ContentBase64))));
        var brief = package.Files.Single(f => f.Path == "brief/task.json");
        using var task = JsonDocument.Parse(Convert.FromBase64String(brief.ContentBase64));
        var input = task.RootElement.GetProperty("input");
        Assert.Contains("重新出题", input.GetProperty("userSupplied").GetProperty("instruction").GetString());
        Assert.Equal(package.BaseRevision, DesignArtifactWorkspaceContract.BuildInputPackage(run, html, [page, first]).BaseRevision);
        Assert.Contains("/workspace/current/", DesignArtifactPromptBuilder.BuildRemoteEnvelope(run));
    }

    [Fact]
    public void LatestReplyOrOriginalUploadSupportsPracticeButFutureReplyCannotRetroactivelyClearAnEarlierResult()
    {
        var run = PracticeRun();
        var file = DesignArtifactWorkspaceContract.ToFile("current/assets/delivery.json", "application/json", Encoding.UTF8.GetBytes(PracticeCourse));
        run.UploadedSources = [new() { FileName = "数量.md", Content = "199条可单包。" }];
        Assert.Contains("练习", InformationDeliveryTemplates.EditorialProblem(Course(PracticeCourse), run));
        run.DeliveryCorrections!.Add(new("second", 2, "201 条需要分包。", DateTime.UtcNow));
        run.DeliveryCorrectionRevision = 2;
        Assert.Contains(file, DesignArtifactWorkspaceContract.BuildInputPackage(run, null, [file]).Files);
        Assert.Contains("练习", InformationDeliveryTemplates.EditorialProblem(Course(PracticeCourse), run));
        run.DeliveryTurnRevision = 2;
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(Course(PracticeCourse), run));
    }

    [Theory]
    [InlineData("199 条", "1199 条")]
    [InlineData("199 条", "199 人")]
    [InlineData("199 条", "199.5 条")]
    [InlineData("51 份", "50 份")]
    public void BothPracticeQuestionAndAnswerCheckTheExactValueAndUnit(string invented, string source)
    {
        var run = PracticeRun();
        run.DeliveryCheckpoint = null;
        run.DeliveryCorrectionRevision = run.DeliveryTurnRevision = 0;
        run.DeliveryCorrections = [];
        run.UploadedSources = [new() { FileName = "测试.md", Content = source }];
        foreach (var inAnswer in new[] { true, false })
        {
            var practice = new { question = inAnswer ? "怎么处理？" : invented, answer = inAnswer ? invented : "查看原文。" };
            var result = Course(JsonSerializer.Serialize(new { chapters = new[] { new { practice } }, openQuestions = Array.Empty<string>() }));
            Assert.Contains("练习", InformationDeliveryTemplates.EditorialProblem(result, run));
        }
    }

    [Fact]
    public void NoDecisionLeavesTheBoundaryOpenAndNonDeliveryEditsKeepTheirFiles()
    {
        var run = PracticeRun();
        run.DeliveryCorrectionRevision = run.DeliveryTurnRevision = 0;
        run.DeliveryCorrections = [];
        var file = DesignArtifactWorkspaceContract.ToFile("current/assets/delivery.json", "application/json", Encoding.UTF8.GetBytes(PracticeCourse));
        var pack = DesignArtifactWorkspaceContract.BuildInputPackage(run, null, [file]);
        Assert.DoesNotContain(file, pack.Files);
        Assert.Equal("200 条", Assert.Single(InformationDeliveryBoundaries.Pending(run)));
        run.DeliverySessionContainers = false;
        run.DeliveryTemplateId = null;
        run.DeliveryCheckpoint = null;
        Assert.Contains(file, DesignArtifactWorkspaceContract.BuildInputPackage(run, null, [file]).Files);
    }

    [Theory]
    [InlineData("请删除 199 条和 201 条这两个算例，恰好 200 条要分包。")]
    [InlineData("撤回 199 条和 201 条的例子。")]
    [InlineData("不要使用 199 条与 201 条举例。")]
    [InlineData("199 条和 201 条不是我的裁定。")]
    [InlineData("请删除‘199 条、200 条、201 条分别如何提交？’这道题。")]
    public void AWithdrawnExampleCannotBeReintroducedByMerelyQuotingItsNumbers(string withdrawal)
    {
        var run = PracticeRun();
        var file = DesignArtifactWorkspaceContract.ToFile("current/assets/delivery.json", "application/json", Encoding.UTF8.GetBytes(PracticeCourse));
        const string authorized = "可以使用 199 条和 201 条作为练习算例。";
        run.DeliveryCorrections!.Add(new("allow", 2, authorized, DateTime.UtcNow));
        run.DeliveryCorrections.Add(new("withdraw", 3, withdrawal, DateTime.UtcNow));
        run.DeliveryCorrectionRevision = 3;
        run.DeliveryTurnRevision = 3;
        Assert.DoesNotContain(file, DesignArtifactWorkspaceContract.BuildInputPackage(run, null, [file]).Files);
        Assert.Contains("练习", InformationDeliveryTemplates.EditorialProblem(Course(PracticeCourse), run));
        Assert.Equal(withdrawal, run.DeliveryCorrections.Last().Text);
        run.DeliveryCorrections.Add(new("restore", 4, authorized, DateTime.UtcNow));
        run.DeliveryCorrectionRevision = 4;
        run.DeliveryTurnRevision = 4;
        Assert.Contains(file, DesignArtifactWorkspaceContract.BuildInputPackage(run, null, [file]).Files);
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(Course(PracticeCourse), run));
    }

    [Theory]
    [InlineData("1,199 条", "199 条", false)]
    [InlineData("1,199 条", "1199 条", true)]
    [InlineData("２００ 条", "200 条", true)]
    [InlineData("200.00 条", "200 条", true)]
    [InlineData("区间有 2，199 条", "2199 条", false)]
    public void PracticeValuesUseWholeQuantitiesAndCompareEquivalentWidths(string source, string example, bool expected)
    {
        var documented = HostedSiteRevisionRules.MeasuredValues(source);
        var proposed = HostedSiteRevisionRules.MeasuredValues(example);
        Assert.NotEmpty(proposed);
        Assert.Equal(expected, proposed.IsSubsetOf(documented));
    }

    [Theory]
    [InlineData("请删除‘199 条、200 条、201 条分别如何提交’这道题。")]
    [InlineData("恰好 200 条不得使用单包。")]
    public void WithdrawingAnExampleCannotEraseTheQuantityInAnIndependentSource(string correction)
    {
        var run = PracticeRun();
        run.DeliveryCorrections!.Add(new("change", 2, correction, DateTime.UtcNow));
        run.DeliveryCorrectionRevision = 2;
        run.DeliveryTurnRevision = 2;
        var file = DesignArtifactWorkspaceContract.ToFile("current/assets/delivery.json", "application/json", Encoding.UTF8.GetBytes(PracticeCourse));
        var package = DesignArtifactWorkspaceContract.BuildInputPackage(run, null, [file]);
        var working = package.Files.Single(x => x.Path == file.Path);
        using var course = JsonDocument.Parse(Convert.FromBase64String(working.ContentBase64));
        var chapters = course.RootElement.GetProperty("chapters");
        Assert.False(chapters[0].TryGetProperty("practice", out _));
        Assert.Equal("超过 200 条需分包。", chapters[1].GetProperty("practice").GetProperty("answer").GetString());
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(Course(course.RootElement.GetRawText()), run));
    }

    [Theory]
    [InlineData("199 条和 201 条有依据吗？")]
    [InlineData("199 条 和 201 条呢?")]
    [InlineData("能否引用 199 条和 201 条")]
    public void AQuestionDoesNotReinstateAWithdrawnExercise(string question)
    {
        var run = PracticeRun();
        run.DeliveryCorrections!.Add(new("remove", 2, "撤回 199 条和 201 条的例子。", DateTime.UtcNow));
        run.DeliveryCorrections.Add(new("question", 3, question, DateTime.UtcNow));
        run.DeliveryTurnRevision = 3;
        Assert.Contains("练习", InformationDeliveryTemplates.EditorialProblem(Course(PracticeCourse), run));
        run.DeliveryCorrections.Add(new("confirm", 4, "199 条可以单包，201 条不能使用单包。", DateTime.UtcNow));
        run.DeliveryTurnRevision = 4;
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(Course(PracticeCourse), run));
    }

    private const string FiveChapterRequest = "使用五章，按条件判断、执行人操作、审核人操作、时限与例外、练习和依据来教。每章用简短口语讲解，明确引用两份资料。";
    private static readonly string[] ChapterNames = ["条件判断", "执行人操作", "审核人操作", "时限与例外", "练习和依据"];

    private static DesignArtifactRun Planned(string? request = FiveChapterRequest) => new()
    {
        Id = "plan", UserId = "author", Operation = DesignArtifactOperations.Generate, DeliverySessionContainers = true,
        DeliveryTemplateId = "team-tutorial", DeliveryTemplateVersion = "1",
        Instruction = InformationDeliveryTemplates.Find("team-tutorial", "1")!.BuildInstructions(request),
    };

    private static ParsedDesignWorkspaceResult Chapters(IEnumerable<string> names)
    {
        var entries = names.Select(title => new
        {
            title, narration = "逐包确认。", steps = new[] { "逐包确认" }, basis = new[] { "归档说明" },
            practice = new { question = "如何确认？", answer = "逐包确认。" }
        });
        return Course(JsonSerializer.Serialize(new { chapters = entries, openQuestions = Array.Empty<string>() })) with
        {
            IndexHtml = "<h1>归档说明</h1>" + string.Concat(names.Select(name => $"<h2>{name}</h2><p>逐包确认。</p>"))
        };
    }

    [Fact]
    public void ExplicitAuthorPlanIsCheckedInBothFilesBeforeCompletionAndBeforeArchive()
    {
        var run = Planned();
        var real = Chapters(["先看结论：逐包确认后按时关闭", "按每包少于 200 条组织提交", "在首次提交当天 16:00 前关闭", "执行全流程检查"]);
        Assert.Contains("5 章", InformationDeliveryTemplates.EditorialProblem(real, run) ?? "");
        var valid = Chapters(ChapterNames);
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(valid, run));
        var reverse = Chapters(ChapterNames.Reverse());
        Assert.Contains("顺序", InformationDeliveryTemplates.EditorialProblem(reverse with { IndexHtml = valid.IndexHtml }, run) ?? "");
        Assert.Contains("网页", InformationDeliveryTemplates.EditorialProblem(valid with { IndexHtml = reverse.IndexHtml }, run) ?? "");
        Assert.NotNull(InformationDeliveryTemplates.EditorialProblem(valid with
        {
            IndexHtml = "<template>" + valid.IndexHtml + "</template><section hidden>" + valid.IndexHtml + "</section>"
        }, run));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(valid with
        {
            IndexHtml = "<h2>资料摘要</h2>" + valid.IndexHtml.Replace("执行人操作", "执行人<em>操作</em>") + "<h2>引用原文</h2>"
        }, run));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("请尽量简短，必要时分成五章。")]
    [InlineData("举例说明“使用五章”的含义。")]
    [InlineData("不要使用五章，按资料组织。")]
    [InlineData("最多五章。")]
    [InlineData("使用五章左右。")]
    [InlineData("使用五章节选中的例子。")]
    public void OnlyAnExplicitStructuralRequestCanConstrainTheCourse(string? prompt)
    {
        var run = Planned(prompt);
        run.KnowledgeReferences = [new() { Title = "条例", Content = FiveChapterRequest }];
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(Chapters(["归档"]), run));
    }

    [Theory]
    [InlineData("使用五章。")]
    [InlineData(FiveChapterRequest)]
    public void PageMustHaveMatchingVisibleChaptersEvenWithoutAnExplicitTitleList(string request)
    {
        var run = Planned(request);
        var course = Chapters(ChapterNames);
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(course, run));
        Assert.NotNull(InformationDeliveryTemplates.EditorialProblem(course with { IndexHtml = "<h2>条件判断</h2>" }, run));
        var wrong = Chapters(["条件判断", "时限与例外", "练习和依据", "执行人操作"]).IndexHtml;
        foreach (var style in new[] { "display: none!important", "color: blue; VISIBILITY:HIDDEN", "opacity: 0" })
        {
            var hidden = "<div style='" + style + "'>" + course.IndexHtml + "</div>";
            Assert.NotNull(InformationDeliveryTemplates.EditorialProblem(course with { IndexHtml = hidden + wrong }, run));
        }
    }

    [Fact]
    public void HiddenHeadingsDoNotSatisfyAPlanEvenWhenAllTitlesMatch()
    {
        var course = Chapters(ChapterNames);
        Assert.NotNull(InformationDeliveryTemplates.EditorialProblem(course with
        {
            IndexHtml = "<div style='display: none'>" + course.IndexHtml + "</div><h2>原文</h2>"
        }, Planned()));
        Assert.NotNull(InformationDeliveryTemplates.EditorialProblem(course with
        {
            IndexHtml = course.IndexHtml.Replace("条件判断", "<span hidden>条件判断</span>")
        }, Planned()));
    }

    [Fact]
    public void ExplicitReplacementTakesPrecedenceWithoutTruncatingNouns()
    {
        var two = Chapters(["准备", "视频讲解"]);
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(two, Planned("使用两章，按准备、视频讲解。")));
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(two, Planned("使用五章。改为两章。")));
    }

    [Fact]
    public void ReaffirmingTheCountKeepsEarlierTitles()
    {
        var run = Planned();
        run.DeliveryCorrections = [new("again", 1, "使用五章。", DateTime.UtcNow)];
        var plan = InformationDeliveryOutline.From(run, 1);
        Assert.Equal(ChapterNames, plan!.Titles);
        run.DeliveryCorrections.Add(new("titles", 2, "使用五章，保留原有标题。", DateTime.UtcNow));
        Assert.Equal(ChapterNames, InformationDeliveryOutline.From(run, 2)!.Titles);
    }

    [Fact]
    public void RecoveryEnvelopeUsesTheSelectedTurnEvenWithANewerQueuedAnswer()
    {
        var run = Planned();
        run.DeliveryCorrections = [new("later", 1, "改为三章。", DateTime.UtcNow)];
        run.DeliveryCorrectionRevision = 1;
        Assert.Contains("exactly 5 chapters", DesignArtifactPromptBuilder.BuildRemoteEnvelope(run));
        run.DeliveryTurnRevision = 1;
        Assert.Contains("exactly 3 chapters", DesignArtifactPromptBuilder.BuildRemoteEnvelope(run));
    }

    [Fact]
    public void ChangedChapterCountComesFromAnAppliedAuthorCorrectionOnly()
    {
        var run = Planned("请分成３章。");
        var two = Chapters(["准备", "核对"]);
        run.DeliveryCorrections = [new("author", 1, "改成两章。", DateTime.UtcNow)];
        Assert.Contains("3 章", InformationDeliveryTemplates.EditorialProblem(two, run) ?? "");
        run.DeliveryTurnRevision = 1;
        Assert.Null(InformationDeliveryTemplates.EditorialProblem(two, run));
        Assert.Contains("2 章", InformationDeliveryTemplates.EditorialProblem(Chapters(ChapterNames), run) ?? "");
    }

    [Fact]
    public void ExplicitOutlineTravelsWithBothNewAndResumedWorkspacesWithoutBecomingEvidence()
    {
        var run = Planned();
        for (var round = 0; round < 2; round++)
        {
            var files = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files;
            using var task = JsonDocument.Parse(Convert.FromBase64String(files.Single(f => f.Path == "brief/task.json").ContentBase64));
            var input = task.RootElement.GetProperty("input");
            var plan = input.GetProperty("chapterPlan");
            Assert.Equal(5, plan.GetProperty("count").GetInt32());
            Assert.Equal(ChapterNames, plan.GetProperty("titles").EnumerateArray().Select(t => t.GetString()).ToArray());
            Assert.Contains("5 章", input.GetProperty("userSupplied").GetProperty("instruction").GetString());
            Assert.Contains("exactly 5 chapters", DesignArtifactPromptBuilder.BuildRemoteEnvelope(run));
            Assert.DoesNotContain(files, f => f.Path.StartsWith("knowledge/"));
            run.DeliveryCheckpoint = new("draft", "hash", "base", "input", 0, null, DateTime.UtcNow);
        }
    }

    [Fact]
    public void SessionBriefTellsCodexHowToReturnTheActualOrderedDecisionIds()
    {
        var run = Planned();
        var when = DateTime.UtcNow;
        foreach (var resume in new[] { false, true })
        {
            if (resume)
            {
                run.DeliveryCheckpoint = new("saved", "hash", "base", "input", 1, null, when);
                run.DeliveryCorrections = [new("next", 2, "周一通知，沿用书面回执。", when), new("first", 1, "周三书面通知。", when)];
                run.DeliveryCorrectionRevision = 2;
                run.DeliveryTurnRevision = 2;
            }
            var files = DesignArtifactWorkspaceContract.BuildInputPackage(run, null).Files;
            string Read(string name) => Encoding.UTF8.GetString(Convert.FromBase64String(files.Single(f => f.Path == name).ContentBase64));
            using var task = JsonDocument.Parse(Read("brief/task.json"));
            var input = task.RootElement.GetProperty("input");
            var meaning = input.GetProperty("userSupplied").GetProperty("instruction").GetString()!;
            Assert.Contains("字符串数组", meaning);
            Assert.Contains("不是对象", meaning);
            var contract = input.GetProperty("deliveryCourse");
            var ids = contract.GetProperty("expectedCorrectionIds").EnumerateArray().Select(x => x.GetString()).ToArray();
            Assert.Equal(resume ? new[] { "first", "next" } : Array.Empty<string>(), ids);
            Assert.Equal(DesignArtifactWorkspaceBroker.DeliverySessionCorrectionIds(run), ids);
            Assert.Equal("assets/delivery.json", contract.GetProperty("path").GetString());
            Assert.Equal("index.html", task.RootElement.GetProperty("responseContract").GetProperty("requiredFile").GetString());
            var check = Read("brief/check-delivery.cjs");
            Assert.Contains("expectedCorrectionIds", check);
            Assert.Contains("checkPageQuantities", check);
            Assert.Contains("index.html", check);
            Assert.Contains("分句", meaning);
            Assert.Contains("每次修改", meaning);
            Assert.DoesNotContain("周一通知", check);
            var command = DesignArtifactPromptBuilder.BuildRemoteEnvelope(run);
            Assert.Contains("check-delivery.cjs", command);
            Assert.Contains("appliedCorrections", command);
            Assert.Contains("knowledge/author-corrections.md", command);
            Assert.DoesNotContain("周一通知", command);
        }
        var plain = new DesignArtifactRun { Id = "plain", Operation = DesignArtifactOperations.Generate, Instruction = "生成页面" };
        Assert.DoesNotContain(DesignArtifactWorkspaceContract.BuildInputPackage(plain, null).Files, f => f.Path == "brief/check-delivery.cjs");
        Assert.DoesNotContain("check-delivery.cjs", DesignArtifactPromptBuilder.BuildRemoteEnvelope(plain));
    }

    [Fact]
    public void ANewerAnswerMustNotBeAcknowledgedWhileAnOlderSessionFinishes()
    {
        var run = Planned();
        var when = DateTime.UtcNow;
        run.DeliveryCorrectionRevision = 2;
        run.DeliveryTurnRevision = 1;
        run.DeliveryCorrections = [new("b", 2, "周一", when), new("a", 1, "周三", when)];
        Assert.Equal(new[] { "a" }, DesignArtifactWorkspaceBroker.DeliverySessionCorrectionIds(run));
        run.DeliveryTurnRevision = 2;
        Assert.Equal(new[] { "a", "b" }, DesignArtifactWorkspaceBroker.DeliverySessionCorrectionIds(run));
        foreach (var invalid in new List<InformationDeliveryCorrection>[]
        {
            [new("a", 1, "周三", when)],
            [new("a", 1, "周三", when), new("a", 2, "周一", when)],
            [new("a", 1, "周三", when), new("b", 1, "周一", when)],
            [new("a", 1, "周三", when), new(" ", 2, "周一", when)],
            [new("a", 0, "周三", when), new("b", 2, "周一", when)],
        })
        {
            run.DeliveryCorrections = invalid;
            Assert.ThrowsAny<InvalidOperationException>(() => DesignArtifactWorkspaceBroker.DeliverySessionCorrectionIds(run));
            Assert.ThrowsAny<InvalidOperationException>(() => DesignArtifactWorkspaceContract.BuildInputPackage(run, null));
        }
    }

    [Theory]
    [InlineData("[]")]
    [InlineData("[{\"id\":\"a\",\"decision\":\"周一\"},{\"id\":\"b\",\"decision\":\"周二\"}]")]
    [InlineData("[\"a\",\"b\",\"c\"]")]
    [InlineData("[\"a\",\"a\"]")]
    [InlineData("[\"A\",\"b\"]")]
    [InlineData("[\"b\",\"a\"]")]
    public void ChangingThePageCannotConfirmAnOldOrMalformedCourse(string receipts)
    {
        const string lesson = """
            {"chapters":[{"title":"通知","narration":"书面通知","steps":["发出通知"],"basis":["通知办法"],
              "practice":{"question":"谁通知？","answer":"执行人"}}],"openQuestions":[],"appliedCorrections":RECEIPTS}
            """;
        var outdated = Course(lesson.Replace("RECEIPTS", receipts)) with { IndexHtml = "<p>收到裁定后周二通知。</p>" };
        var failure = Assert.Throws<DeliveryCourseRejection>(() => InformationDeliveryTemplates.ValidateSessionCourse(outdated, ["a", "b"]));
        Assert.Equal("delivery_receipt_mismatch", failure.Reason);
        var actual = Course(lesson.Replace("RECEIPTS", """["a","b"]"""));
        Assert.False(InformationDeliveryTemplates.ValidateSessionCourse(actual, ["a", "b"]));
        Assert.True(InformationDeliveryTemplates.ValidateSessionCourse(actual, ["a", "b"], unresolvedBoundary: true));
    }

    private static ParsedDesignWorkspaceResult Course(string json)
    {
        var bytes = Encoding.UTF8.GetBytes(json);
        return new("", [new(InformationDeliveryTemplates.CoursePath, Convert.ToBase64String(bytes), "", bytes.Length, "application/json")]);
    }
}
