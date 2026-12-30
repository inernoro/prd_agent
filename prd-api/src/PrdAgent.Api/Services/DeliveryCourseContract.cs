using System.Text;
using System.Text.Json;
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
    // 课程之外的模型摘要或决定未经作者确认。原始包仍按原哈希保存，
    // 作者、接收者和下一轮工作区只使用相同的课程字段。
    internal static string? ReadableText(DesignWorkspaceFile? file, bool interactive = false) => file == null ? null :
        ReadableText(file.Path, Encoding.UTF8.GetString(Convert.FromBase64String(file.ContentBase64)), interactive);

    internal static string? ReadableText(string? path, string? text, bool interactive = false)
    {
        if (path != InformationDeliveryTemplates.CoursePath || text == null) return text;
        try
        {
            using var doc = JsonDocument.Parse(text);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return null;
            using var stream = new MemoryStream();
            using var writer = new Utf8JsonWriter(stream);
            var changed = false;
            var lesson = interactive && DeliveryLesson.Marked(doc.RootElement);
            WriteFields(doc.RootElement, lesson
                ? ["lessonVersion", "chapters", "openQuestions", "appliedCorrections"]
                : ["chapters", "openQuestions", "appliedCorrections"]);
            if (!changed) return text;
            writer.Flush();
            return Encoding.UTF8.GetString(stream.GetBuffer(), 0, (int)stream.Length);

            void WriteFields(JsonElement item, string[] fields)
            {
                writer.WriteStartObject();
                var count = 0;
                foreach (var name in fields)
                {
                    if (!item.TryGetProperty(name, out var value)) continue;
                    // Optional exercises can be unfinished. Use the same text fields as the reader.
                    if (name is "practice" or "scene" && value.ValueKind is not (JsonValueKind.Object or JsonValueKind.Null)) continue;
                    if (name is "question" or "answer" or "focus" && value.ValueKind != JsonValueKind.String) continue;
                    if (name is "kind" or "value" && value.ValueKind != JsonValueKind.String) continue;
                    if (name is "choices" or "labels" && (value.ValueKind != JsonValueKind.Array
                        || value.EnumerateArray().Any(v => v.ValueKind != JsonValueKind.String))) continue;
                    if (name == "shots" && (value.ValueKind != JsonValueKind.Array || value.EnumerateArray().Any(v => v.ValueKind != JsonValueKind.Object))) continue;
                    if (name is "sentence" or "correct" && (value.ValueKind != JsonValueKind.Number || !value.TryGetInt32(out _))) continue;
                    count++;
                    writer.WritePropertyName(name);
                    if (name == "chapters" && value.ValueKind == JsonValueKind.Array)
                    {
                        writer.WriteStartArray();
                        foreach (var chapter in value.EnumerateArray())
                        {
                            if (chapter.ValueKind == JsonValueKind.Object)
                                WriteFields(chapter, lesson
                                    ? ["title", "narration", "steps", "basis", "practice", "scene", "shots"]
                                    : ["title", "narration", "steps", "basis", "practice"]);
                            else writer.WriteRawValue(chapter.GetRawText());
                        }
                        writer.WriteEndArray();
                    }
                    else if (name == "practice" && value.ValueKind == JsonValueKind.Object)
                        WriteFields(value, lesson ? ["question", "answer", "choices", "correct", "focus"] : ["question", "answer"]);
                    else if (name == "shots")
                    {
                        writer.WriteStartArray();
                        foreach (var shot in value.EnumerateArray())
                            WriteFields(shot, ["sentence", "kind", "labels", "value"]);
                        writer.WriteEndArray();
                    }
                    else if (name == "scene" && value.ValueKind == JsonValueKind.Object)
                        WriteFields(value, ["kind", "labels", "value"]);
                    else writer.WriteRawValue(value.GetRawText());
                }
                writer.WriteEndObject();
                changed |= count != item.EnumerateObject().Count();
            }
        }
        catch (JsonException)
        {
            // A file observed during a live write may still be incomplete.
            return null;
        }
    }

    internal static DesignWorkspaceFile ForRevision(DesignWorkspaceFile file, bool interactive = false)
    {
        if (file.Path != "current/" + InformationDeliveryTemplates.CoursePath) return file;
        var original = Encoding.UTF8.GetString(Convert.FromBase64String(file.ContentBase64));
        var text = ReadableText(InformationDeliveryTemplates.CoursePath, original, interactive)
            ?? throw new DeliveryCourseRejection("delivery_course_json_invalid");
        return text == original ? file :
            DesignArtifactWorkspaceContract.ToFile(file.Path, file.MediaType, Encoding.UTF8.GetBytes(text));
    }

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
    internal static string CheckSource { get; } = LoadCheckSource();

    private static string LoadCheckSource()
    {
        using var stream = typeof(DeliveryCourseContract).Assembly.GetManifestResourceStream("InformationDelivery.check-delivery.cjs")
            ?? throw new InvalidOperationException("缺少信息传递工作区预检脚本。");
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    }
}
