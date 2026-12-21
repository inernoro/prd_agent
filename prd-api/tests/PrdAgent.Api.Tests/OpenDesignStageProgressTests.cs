using System.Text.Json;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests;

/// <summary>
/// 守的是「OpenDesign 生成的 9–12 分钟里进度不再停在 18%」（2026-09-23 用户报告）。
/// 用真实的阶段事件序列回放（CDS 约每 3 秒发一条 open_design_running），断言进度只增不减、
/// 首轮设计期间持续往前走、阶段文案带着用时、更新条数远低于生命周期上限。
/// 红绿闭环：把执行器里新增的 status 分支删掉，接线守卫会红；把 Observe 改成恒返回 null，回放用例会红。
/// </summary>
public sealed class OpenDesignStageProgressTests
{
    [Fact]
    public void CountsRequestsIncludingRetriesWithoutClaimingProviderCalls()
    {
        const string phase = "正在生成 · 已运行 1 分 00 秒";
        Assert.Equal(phase, HostedSiteEditRunWorker.WithModelRequests(phase, 0));
        Assert.Equal(phase + " · 模型请求 60 次（含重试）",
            HostedSiteEditRunWorker.WithModelRequests(phase, 60));
    }

    [Fact]
    public void ReportsDraftTransferFailureWithoutLosingTheActiveStage()
    {
        var tracker = new OpenDesignStageProgress(editing: false, startProgress: 18);
        var reviewing = tracker.Observe("open_design_reviewing", 0, null)!;
        var retry = tracker.Observe("open_design_preview_failed", null, null)!;
        Assert.Contains("回传未获确认", retry.Phase);
        Assert.Equal(reviewing.Progress, retry.Progress);
        Assert.Equal(reviewing.PhaseCode, tracker.Observe("open_design_running", 20, null)!.PhaseCode);
    }

    [Fact]
    public void AuthorQuestionsAndRevisionsHaveDistinctPhases()
    {
        var tracker = new OpenDesignStageProgress(editing: false, startProgress: 18);
        Assert.Equal(DesignArtifactPhaseCodes.WaitingForAuthor, tracker.Observe("open_design_delivery_waiting", 15, null)?.PhaseCode);
        Assert.Equal(DesignArtifactPhaseCodes.ApplyingAuthorCorrection, tracker.Observe("open_design_delivery_corrections", 30, null)?.PhaseCode);
    }

    [Theory]
    [InlineData("status", "cds-a", "cds-a", "container_starting", true, true)]
    [InlineData("status", "cds-old", "cds-a", "container_starting", true, false)]
    [InlineData("status", null, "cds-a", "container_starting", true, false)]
    [InlineData("status", "cds-a", null, "container_starting", true, false)]
    [InlineData("status", "cds-a", "cds-a", "open_design_running", true, false)]
    [InlineData("text_delta", "cds-a", "cds-a", "container_starting", true, false)]
    [InlineData("status", "cds-a", "cds-a", "container_starting", false, false)]
    public void 工作区镜像摘要来自同一轮CDS会话的容器启动回执(string type, string? source, string? current,
        string reason, bool pinned, bool matches)
    {
        const string repository = "ghcr.io/inernoro/prd_agent/opendesign-runtime";
        var digest = "sha256:" + new string('a', 64);
        var payload = JsonSerializer.Serialize(new { reason, image = pinned ? $"{repository}@{digest}" : $"{repository}:latest" });
        var evt = new InfraAgentEventView("event", "map-session", 1, "run", type, payload, DateTime.UtcNow, source);

        Assert.Equal(matches ? digest : null, OpenDesignRemoteArtifactExecutor.ReadCdsRuntimeImageDigest(evt, current));
    }

    private static List<OpenDesignProgressUpdate> Replay(
        OpenDesignStageProgress tracker,
        IEnumerable<(string Reason, int? Elapsed, int? Attempt)> events)
    {
        var updates = new List<OpenDesignProgressUpdate>();
        foreach (var (reason, elapsed, attempt) in events)
        {
            var update = tracker.Observe(reason, elapsed, attempt);
            if (update != null)
                updates.Add(update);
        }
        return updates;
    }

    private static IEnumerable<(string, int?, int?)> Running(int seconds)
    {
        for (var t = 0; t <= seconds; t += 3)
            yield return ("open_design_running", t, null);
    }

    private static IEnumerable<(string, int?, int?)> TypicalGenerate()
    {
        yield return ("workspace_downloading", null, null);
        yield return ("workspace_materialized", null, null);
        yield return ("container_starting", null, null);
        yield return ("container_ready", null, null);
        yield return ("open_design_importing", null, null);
        yield return ("open_design_run_starting", null, null);
        foreach (var e in Running(480)) yield return e;
        yield return ("open_design_reviewing", null, null);
        foreach (var e in Running(120)) yield return e;
        yield return ("workspace_collecting", null, null);
        yield return ("deliverable_entry_resolved", null, null);
        yield return ("workspace_committing", null, null);
    }

    [Fact]
    public void 一次典型生成的进度全程只增不减且不越过收尾区间()
    {
        var updates = Replay(new OpenDesignStageProgress(editing: false, startProgress: 18), TypicalGenerate());

        Assert.NotEmpty(updates);
        for (var i = 1; i < updates.Count; i++)
            Assert.True(updates[i].Progress >= updates[i - 1].Progress, $"第 {i} 条进度倒退");
        Assert.All(updates, u => Assert.InRange(u.Progress, 18, OpenDesignStageProgress.MaxProgress));
        Assert.Equal(85, updates[^1].Progress);
        Assert.Equal("正在提交产物", updates[^1].Phase);
    }

    [Fact]
    public void 首轮设计期间进度持续往前走而不是停在一个数上()
    {
        var tracker = new OpenDesignStageProgress(editing: false, startProgress: 18);
        Replay(tracker, TypicalGenerate().Take(6));
        var atStart = tracker.Progress;

        var designing = Replay(tracker, Running(480));

        Assert.True(designing.Count >= 20, $"8 分钟只出了 {designing.Count} 条更新，用户仍会以为卡住");
        Assert.True(tracker.Progress >= atStart + 30, $"8 分钟只从 {atStart} 走到 {tracker.Progress}");
        Assert.All(designing.Skip(1), u => Assert.Contains("已运行", u.Phase));
        Assert.Contains("8 分 00 秒", designing[^1].Phase);
    }

    [Fact]
    public void 同一个15秒窗口里的多条运行事件只写一次()
    {
        var tracker = new OpenDesignStageProgress(editing: false, startProgress: 18);
        tracker.Observe("open_design_run_starting", null, null);

        var first = tracker.Observe("open_design_running", 15, null);
        var same = tracker.Observe("open_design_running", 18, null);
        var next = tracker.Observe("open_design_running", 30, null);

        Assert.NotNull(first);
        Assert.Null(same);
        Assert.NotNull(next);
    }

    [Fact]
    public void 整次生成的写入条数远低于生命周期上限()
    {
        var updates = Replay(new OpenDesignStageProgress(editing: false, startProgress: 18), TypicalGenerate());

        // 生命周期服务每个 run 最多保留 1000 条非权威事件；15 分钟上限的运行不该逼近它。
        Assert.InRange(updates.Count, 20, 120);
    }

    [Fact]
    public void 修复回路回到运行中时进度不能倒退且文案说明第几次修复()
    {
        var tracker = new OpenDesignStageProgress(editing: false, startProgress: 18);
        Replay(tracker, TypicalGenerate().TakeWhile(e => e.Item1 != "workspace_collecting"));
        var beforeRepair = tracker.Progress;

        var repair = Replay(tracker, new (string, int?, int?)[]
        {
            ("open_design_quality_repairing", null, 1),
            ("open_design_running", 3, null),
            ("open_design_running", 45, null),
        });

        Assert.NotEmpty(repair);
        Assert.All(repair, u => Assert.True(u.Progress >= beforeRepair));
        Assert.All(repair, u => Assert.Equal("repairing-quality", u.PhaseCode));
        Assert.Contains("第 1 次", repair[0].Phase);
        Assert.Contains("已运行", repair[^1].Phase);
    }

    [Fact]
    public void 质量修复按截止时间收口后仍停留在成果修正阶段()
    {
        var tracker = new OpenDesignStageProgress(editing: false, startProgress: 18);
        Replay(tracker, TypicalGenerate().TakeWhile(e => e.Item1 != "workspace_collecting"));

        var update = tracker.Observe("open_design_quality_repair_budget_exhausted", null, 1);

        Assert.NotNull(update);
        Assert.Equal("repairing-quality", update!.PhaseCode);
        Assert.Contains("第 1 次", update.Phase);
    }

    [Fact]
    public void 浏览器质量阶段只展示成果语言且不泄露测量参数()
    {
        var tracker = new OpenDesignStageProgress(editing: false, startProgress: 18);

        var update = tracker.Observe("open_design_browser_quality_checking", null, null);

        Assert.NotNull(update);
        Assert.Equal(81, update!.Progress);
        Assert.Equal("正在检查桌面与移动端布局", update.Phase);
        Assert.Equal(DesignArtifactPhaseCodes.ReviewingPage, update.PhaseCode);
        Assert.DoesNotContain("1440", update.Phase, StringComparison.Ordinal);
        Assert.DoesNotContain("Chromium", update.Phase, StringComparison.Ordinal);
    }

    [Fact]
    public void 认不出的阶段不编造进度()
    {
        var tracker = new OpenDesignStageProgress(editing: false, startProgress: 18);

        Assert.Null(tracker.Observe("something_new_from_cds", 30, null));
        Assert.Null(tracker.Observe(null, null, null));
        Assert.Equal(18, tracker.Progress);
    }

    [Fact]
    public void 真实阶段只输出有限稳定阶段码()
    {
        var updates = Replay(new OpenDesignStageProgress(editing: false, startProgress: 18), TypicalGenerate());
        var allowed = new HashSet<string>(StringComparer.Ordinal)
        {
            DesignArtifactPhaseCodes.PreparingWorkspace,
            DesignArtifactPhaseCodes.ReadingSources,
            DesignArtifactPhaseCodes.StartingDesign,
            DesignArtifactPhaseCodes.ComposingPage,
            DesignArtifactPhaseCodes.ReviewingPage,
            DesignArtifactPhaseCodes.RepairingQuality,
            DesignArtifactPhaseCodes.CollectingArtifact,
            DesignArtifactPhaseCodes.CommittingArtifact,
        };

        Assert.All(updates, update => Assert.Contains(update.PhaseCode, allowed));
        Assert.DoesNotContain(updates, update => string.IsNullOrWhiteSpace(update.PhaseCode));
    }

    [Fact]
    public void 原始文本与隐式推理不进入用户可见分片()
    {
        var translator = new OpenDesignEventTranslator(editing: false, startProgress: 18);

        Assert.Null(translator.ToChunk(OpenDesignEventTranslator.TextDelta,
            "{\"text\":\"cat /workspace/index.html && print secret\"}"));
        Assert.Null(translator.ToChunk(OpenDesignEventTranslator.Thinking,
            "{\"text\":\"hidden chain of thought\"}"));
    }

    [Fact]
    public void 修改已有页面时文案说的是修改而不是设计新页面()
    {
        var tracker = new OpenDesignStageProgress(editing: true, startProgress: 18);
        tracker.Observe("open_design_run_starting", null, null);

        var update = tracker.Observe("open_design_running", 30, null);

        Assert.NotNull(update);
        Assert.StartsWith("OpenDesign 正在修改页面", update!.Phase);
    }

    [Fact]
    public void 代码视频显示视频创作阶段和视频失败消息()
    {
        var tracker = new OpenDesignStageProgress(editing: false, startProgress: 18, codeFilm: true);
        Assert.Equal("OpenDesign 正在读取原稿和风格", tracker.Observe("open_design_importing", null, null)?.Phase);
        Assert.Equal("OpenDesign 开始创作视频", tracker.Observe("open_design_run_starting", null, null)?.Phase);
        Assert.StartsWith("OpenDesign 正在创作视频", tracker.Observe("open_design_running", 30, null)!.Phase);

        var error = OpenDesignEventTranslator.RemoteFailure(
            """{"code":"workspace_package_invalid","message":"invalid workspace"}""", codeFilm: true);
        Assert.StartsWith("视频生成失败", error.Message);
    }

    [Fact]
    public void 起始进度高于阶段目标时沿用起始进度()
    {
        var tracker = new OpenDesignStageProgress(editing: false, startProgress: 40);

        var update = tracker.Observe("container_ready", null, null);

        Assert.NotNull(update);
        Assert.Equal(40, update!.Progress);
    }

    [Fact]
    public void 模型终审按预算收口后明确转入浏览器检查而不是继续显示卡住()
    {
        var tracker = new OpenDesignStageProgress(editing: false, startProgress: 18);
        tracker.Observe("open_design_reviewing", null, null);

        var converged = tracker.Observe("open_design_review_budget_exhausted", null, null);

        Assert.NotNull(converged);
        Assert.Equal(75, converged!.Progress);
        Assert.Equal(DesignArtifactPhaseCodes.ReviewingPage, converged.PhaseCode);
        Assert.Contains("按时间预算收口", converged.Phase);
        Assert.Contains("浏览器检查", converged.Phase);
    }

    [Theory]
    [InlineData(0, "0 秒")]
    [InlineData(59, "59 秒")]
    [InlineData(60, "1 分 00 秒")]
    [InlineData(605, "10 分 05 秒")]
    public void 用时格式对人友好(int seconds, string expected)
        => Assert.Equal(expected, OpenDesignStageProgress.FormatElapsed(seconds));

    private static string Source(params string[] relative)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir != null)
        {
            var candidate = Path.Combine(new[] { dir.FullName }.Concat(relative).ToArray());
            if (File.Exists(candidate)) return File.ReadAllText(candidate);
            dir = dir.Parent;
        }
        throw new FileNotFoundException($"定位不到 {string.Join('/', relative)}——守卫本身失效了，请修这里而不是删掉它");
    }

    [Fact]
    public void 接线守卫_执行器必须把status事件交给进度翻译器_worker必须写入phase分片()
    {
        var executor = Source("prd-api", "src", "PrdAgent.Api", "Services", "DesignArtifactExecutor.cs");
        var service = Source("prd-api", "src", "PrdAgent.Api", "Services", "OpenDesignServiceArtifactExecutor.cs");
        var translator = Source("prd-api", "src", "PrdAgent.Api", "Services", "OpenDesignEventTranslator.cs");
        var worker = Source("prd-api", "src", "PrdAgent.Api", "Services", "HostedSiteEditRunWorker.cs");

        // 两条传输面（经 CDS 会话 / 直连设计执行服务）共用同一个翻译器，翻译器把 status 交给进度翻译。
        Assert.Contains("case InfraAgentEventTypes.Status:", executor);
        Assert.Contains("translator.ToChunk(", executor);
        Assert.Contains("translator.ToChunk(", service);
        Assert.Contains("_stageProgress.Observe(", translator);
        Assert.Contains("chunk.Type == \"phase\"", worker);
    }
}
