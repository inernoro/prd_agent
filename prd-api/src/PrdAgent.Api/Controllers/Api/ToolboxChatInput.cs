using System.Text.Json.Nodes;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>工具试问、工具会话、基础能力共用一条附件处理路径。提问附件只来自当前用户，不改变智能体自带的资料范围。</summary>
internal sealed record ToolboxChatInput(JsonArray Messages, bool HasImages)
{
    internal const string FileQuestion = "请分析所附的资料，回答其中的问题或概括要点。";

    internal static string Question(DirectChatRequest request)
    {
        var text = ReadingSkills.Question(request.Message, request.ReadingSkill);
        return text.Length == 0 && request.AttachmentIds is { Count: > 0 } ? FileQuestion : text;
    }

    internal static List<string> Ids(DirectChatRequest request) =>
        (request.AttachmentIds ?? []).Concat((request.History ?? []).TakeLast(20)
            .Where(row => row.Role == "user").SelectMany(row => row.AttachmentIds ?? []))
            .Where(id => !string.IsNullOrWhiteSpace(id)).Distinct().ToList();

    internal static ToolboxChatInput? Build(
        string prompt, string question, DirectChatRequest request, string userId,
        IEnumerable<Attachment> files, Func<string, string> imageUrl)
    {
        var available = files.Where(a => a.UploaderId == userId).ToDictionary(a => a.AttachmentId);
        var messages = new JsonArray { new JsonObject { ["role"] = "system", ["content"] = prompt } };
        var hasImages = false;
        var current = (request.AttachmentIds ?? []).Distinct().ToList();
        var seen = new HashSet<string>(current);

        JsonNode? Content(string text, IEnumerable<string> ids, bool required)
        {
            var parts = new List<string>();
            var urls = new List<string>();
            foreach (var id in ids)
            {
                if (!available.TryGetValue(id, out var file))
                {
                    if (required) return null;
                    continue;
                }
                if (file.MimeType.StartsWith("image/", StringComparison.OrdinalIgnoreCase))
                {
                    var url = string.IsNullOrWhiteSpace(file.StorageKey) ? file.Url : imageUrl(file.StorageKey);
                    if (!string.IsNullOrWhiteSpace(url)) urls.Add(url);
                    else if (required) return null;
                }
                else if (!string.IsNullOrWhiteSpace(file.ExtractedText))
                    parts.Add($"=== 文件: {file.FileName} ===\n{file.ExtractedText}");
                else if (required) return null;
            }

            if (parts.Count > 0)
                text += "\n\n以下是用户上传的文件内容，请基于这些内容回答：\n\n" + string.Join("\n\n", parts);
            if (urls.Count == 0) return JsonValue.Create(text);
            hasImages = true;
            var content = new JsonArray { new JsonObject { ["type"] = "text", ["text"] = text } };
            foreach (var url in urls)
                content.Add(new JsonObject { ["type"] = "image_url", ["image_url"] = new JsonObject { ["url"] = url } });
            return content;
        }

        // 当前一轮有附件不可读就明确报错。过期的历史附件不阻塞下一轮，也不把文件反复拼进上下文。
        var input = Content(question, current, true);
        if (input == null) return null;
        foreach (var row in (request.History ?? []).TakeLast(20))
        {
            var content = row.Role == "user"
                ? Content(row.Content, (row.AttachmentIds ?? []).Where(seen.Add), false)
                : JsonValue.Create(row.Content);
            messages.Add(new JsonObject { ["role"] = row.Role, ["content"] = content });
        }
        messages.Add(new JsonObject { ["role"] = "user", ["content"] = input });
        return new ToolboxChatInput(messages, hasImages);
    }
}
