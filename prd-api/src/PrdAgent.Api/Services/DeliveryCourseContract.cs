using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

// 结果回传只允许这些固定原因。不要将课程、作者编号、文件名或解析异常送入匿名接口。
internal sealed class DeliveryCourseRejection(string reason)
    : InvalidOperationException(Explain(reason) ?? throw new ArgumentOutOfRangeException(nameof(reason)))
{
    public string Reason { get; } = reason;

    internal static string? Explain(string? reason) => reason switch
    {
        "delivery_receipt_mismatch" => "教程文件的回执未按顺序完整记录本轮作者补答，无法确认已应用。",
        "delivery_course_missing" => "没有收到教程文件。",
        "delivery_course_too_large" => "教程文件超过了大小限制。",
        "delivery_course_json_invalid" => "教程文件格式不完整。",
        "delivery_questions_invalid" => "教程文件的待答问题列表格式不正确。",
        "delivery_chapters_invalid" => "教程需要 1 至 12 个有效章节。",
        "delivery_chapter_invalid" => "教程章节缺少有效的标题、讲解、步骤或依据。",
        "delivery_practice_missing" => "教程尚缺基于资料的练习题和参考答案。",
        _ => null,
    };
}

internal static class DeliveryCourseContract
{
    // 新输入包取当前全部裁定。提交和恢复只认当轮，从而不要求旧会话提前确认运行中到达的新补答。
    internal static InformationDeliveryCorrection[] Corrections(DesignArtifactRun run, int? throughTurn = null)
    {
        var revision = throughTurn ?? run.DeliveryCorrectionRevision;
        var entries = (run.DeliveryCorrections ?? [])
            .Where(item => throughTurn == null || item.Revision <= revision)
            .OrderBy(item => item.Revision).ToArray();
        const string incomplete = "本轮作者补答记录不完整，未确认教程。请核对补答记录后再试。";
        if (revision < 0 || revision > run.DeliveryCorrectionRevision || entries.Length != revision)
            throw new InvalidOperationException(incomplete);
        var ids = new HashSet<string>(StringComparer.Ordinal);
        for (var i = 0; i < entries.Length; i++)
            if (entries[i].Revision != i + 1 || string.IsNullOrWhiteSpace(entries[i].Id) || !ids.Add(entries[i].Id))
                throw new InvalidOperationException(incomplete);
        return entries;
    }

    // 仅由工作区内的 Codex 使用。MAP 在提交时仍独立验证完整产物，不能相信自检声明。
    internal const string CheckPath = "brief/check-delivery.cjs";
    internal const string CheckCommand = "\"${OD_NODE_BIN:-node}\" /workspace/" + CheckPath;
    internal const string CheckSource = """
        'use strict';
        // MAP 提供的只读预检。在工作区内运行，任何资料和补答都仅作为数据读取。
        const fs = require('node:fs');
        const path = require('node:path');
        const assert = require('node:assert/strict');
        const root = path.dirname(__dirname);
        const { deliveryCourse: contract, chapterPlan } =
          JSON.parse(fs.readFileSync(path.join(__dirname, 'task.json'), 'utf8')).input;
        const file = path.join(root, 'assets', 'delivery.json');
        assert(fs.lstatSync(path.dirname(file)).isDirectory() && fs.lstatSync(file).isFile(), '请保存实际课程文件');
        assert(fs.statSync(file).size <= 24000, '课程超过 24000 字节，请压缩重复内容');
        let course;
        try { course = JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch { throw Error('assets/delivery.json 必须是完整的 UTF-8 JSON'); }
        const text = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
        const list = (xs, min) => Array.isArray(xs) && xs.length >= min && xs.length <= 12 && xs.every(x => text(x, 800));
        assert(list(course?.openQuestions, 0), 'openQuestions 必须是字符串数组，保留未决事项，无待答问题时为 []');
        const ids = course.appliedCorrections;
        const expected = contract.expectedCorrectionIds;
        assert(Array.isArray(ids) && ids.length === expected.length && ids.every((id, i) => typeof id === 'string' && id === expected[i]),
          '请逐条核对并落实作者裁定，再将 appliedCorrections 写为与 input.deliveryCourse.expectedCorrectionIds 严格一致的字符串数组，不要写对象');
        assert(Array.isArray(course.chapters) && course.chapters.length >= 1 && course.chapters.length <= 12, 'chapters 应有 1 至 12 章');
        let practice = false;
        for (const [i, chapter] of course.chapters.entries()) {
          assert(text(chapter?.title, 100) && text(chapter.narration, 1600) && list(chapter.steps, 1) && list(chapter.basis, 1),
            '请核对第 ' + (i + 1) + ' 章的 title、narration、steps 和 basis');
          if (text(chapter.practice?.question, 300) && text(chapter.practice?.answer, 800)) practice = true;
        }
        if (!course.openQuestions.length) {
          assert(practice, '请提供至少一组基于资料的练习题和答案');
          if (chapterPlan) {
            assert(course.chapters.length === chapterPlan.count, '请核对指定章数');
            if (chapterPlan.titles.length) assert(chapterPlan.titles.every((t, i) => t === course.chapters[i]?.title), '请核对指定标题和顺序');
          }
        }
        console.log('课程结构和补答编号核对完成。请再逐条核对网页、讲稿与作者裁定的含义。');
        """;
}
