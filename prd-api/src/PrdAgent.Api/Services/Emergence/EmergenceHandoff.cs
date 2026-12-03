using System.Security.Cryptography;
using System.Text;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>
/// 一条方向交出去时怎么写。分两份：
/// 交代（做什么、给谁看、还不知道的）只作为要求；材料（引用的原文）才可以写进作品。
/// 混在一起送，生成服务会把内部交代当成可以发布的内容。
/// </summary>
public static class EmergenceHandoff
{
    /// <summary>后面的话只给模型，不给用户看，也不进重试时回填的要求</summary>
    private const string GuardMark = "\n\n【只用来理解要求，不要写进页面】\n";
    /// <summary>网页生成要求的上限是 4000 字，留出补充说明的位置</summary>
    public const int MaxRequestCharacters = 4000;

    /// <summary>同一条方向的同一种作品只有一件</summary>
    public static string WorkId(string nodeId, string kind) => Hash($"emergence-work\n{nodeId}\n{kind}")[..32];

    /// <summary>接手页输入框里预先写好的要求，用户可以改</summary>
    public static string Request(EmergenceWork work)
    {
        var lines = new List<string> { work.Task.Trim() };
        if (!string.IsNullOrWhiteSpace(work.Audience)) lines.Add($"给{work.Audience.Trim()}看。");
        if (!string.IsNullOrWhiteSpace(work.Description) && work.Description.Trim() != work.Task.Trim()) lines.Add($"思路：{work.Description.Trim()}");
        lines.Add("数字和说法只用带入的原文。");
        var room = 2400;
        var notes = work.Notes.Select(x => $"{EmergenceNoteKind.Label(x.Kind)}：{x.Text.Trim()}").TakeWhile(x => (room -= x.Length) > 0).ToList();
        lines.AddRange(notes);
        if (notes.Count < work.Notes.Count) lines.Add($"另有 {work.Notes.Count - notes.Count} 条写不下，列在上面的交代里，也要做到。");
        return string.Join("\n", lines.Where(x => x.Length > 0));
    }

    /// <summary>真正交给生成服务的要求：用户写的，加上哪些话不能出现</summary>
    public static string Instruction(EmergenceWork work, string request)
    {
        var sb = new StringBuilder(Visible(request).Trim()).Append(GuardMark);
        if (!string.IsNullOrWhiteSpace(work.Unknown))
            sb.Append("还没有确认的事：").Append(work.Unknown.Trim()).AppendLine("。页面不要对这件事下结论，也不要把这句话写出来。");
        sb.Append("页面只写读者要看的内容。不要出现「做什么」「给谁看」「还不知道」「依据」「资料」这类内部说法，")
          .Append("不要提到资料的名字、段落编号和来源，也不要复述上面的要求。");
        return sb.ToString();
    }

    public static string Visible(string instruction)
    {
        var at = instruction.IndexOf(GuardMark, StringComparison.Ordinal);
        return at < 0 ? instruction : instruction[..at];
    }

    /// <summary>
    /// 可以写进作品的原文。只有原文本身：不带材料名、段号，也不带标题，
    /// 生成服务会把资料里的标题当成页面必须有的章节。
    /// </summary>
    public static DesignUploadedSource Material(EmergenceWork work, IReadOnlyList<EmergenceRef> refs)
    {
        var text = refs.Count > 0
            ? string.Join("\n\n", refs.Select(x => x.Quote.Trim()).Distinct())
            : work.Description.Trim();
        var hash = Hash(text);
        return new DesignUploadedSource
        {
            AttachmentId = hash[..32], FileName = "带入的原文.md", MimeType = "text/markdown", Content = text, ContentHash = hash,
        };
    }

    /// <summary>
    /// 知识条目的正文：这条方向说了什么、依据哪几段。交代不进正文，
    /// 以后拿这篇条目去做网页时，也不会被写给读者看。
    /// </summary>
    public static string EntryBody(EmergenceWork work)
    {
        var sb = new StringBuilder();
        // 知识库拿正文的第一个标题当名字，不写就会叫「依据」
        sb.Append("# ").AppendLine(work.Title.ReplaceLineEndings(" ").Trim()).AppendLine();
        sb.AppendLine(work.Description.Trim()).AppendLine();
        sb.AppendLine("## 依据").AppendLine();
        if (work.Refs.Count > 0)
            foreach (var reference in work.Refs) sb.Append("> ").AppendLine(reference.Quote.Replace("\n", " ", StringComparison.Ordinal)).AppendLine();
        else
            // 旧方向没有逐段依据，照实写，不冒充原文
            sb.AppendLine("来自方向说明，不是逐段核对过的原文：").AppendLine().AppendLine(work.LegacyGrounding?.Trim() ?? "没有写下依据。").AppendLine();
        return sb.ToString().TrimEnd() + "\n";
    }

    public static class EntryMetadata
    {
        public const string WorkId = "emergenceWorkId";
        public const string TreeId = "emergenceTreeId";
        public const string NodeId = "emergenceNodeId";
    }

    private static string Hash(string text) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant();
}
