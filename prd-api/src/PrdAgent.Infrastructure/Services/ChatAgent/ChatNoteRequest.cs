using System.Text.RegularExpressions;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;

namespace PrdAgent.Infrastructure.Services.ChatAgent;

/// <summary>
/// 既往的保存要求只提供上下文。只从本轮用户的直接指令开放写入，
/// 不扫描历史、系统提示、工具返回值或引用的原文。工具内部仍须核验目标空间权限。
/// </summary>
internal static class ChatNoteRequest
{
    internal const string ToolName = "chat_save_note";

    private const RegexOptions Options = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking;
    private static readonly Regex Quoted = new(
        """```[\s\S]*?```|`[^`]*`|「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|(?:^|\\n)[ \t]*>[^\n]*""", Options | RegexOptions.Multiline);
    private static readonly Regex Action = new(
        @"(?:保存|存入|存到|存进|存为|存一份|存一下|存起来|存成|记下来|记一下|记到|记入|入库|归档|收录|写入|写进|写到|录入|添加到|加入|放进|放到|添加至|收进)", Options);
    private static readonly Regex Refusal = new(
        @"(?:不要|不许|不用|不必|无需|拒绝|不再|别再|请勿|不需要|不想|不能|暂不|先不|别|禁止|无需再)\s*(?:再|帮我|替我|自动|重复|继续|重新|执行|直接|进行|把|将)*\s*(?:保存|存|记|入库|收录|归档|写入|写进|写到|放|添加|录入)|\b(?:do not|don't|never)\s+(?:save|store|record)\b", Options);
    private static readonly Regex Request = new(
        @"^(?:请|请你|帮我|帮忙|帮我把|替我|给我|为我|麻烦你|麻烦|能否|你能|可以|我想|我需要|我希望|我要|先|再|然后|并|并且|也|直接|现在|重新|另|顺便|继续|同时|另外|一起|就|试着|\s)*(?:(?:把|将)[^，,。！？!?；;\n]*?)?$", Options);
    private static readonly Regex Conjunction = new(
        @"(?:并且?|一并|然后|接着|随后|同时|顺便|之后|完后|再|以及|还要|另外)\s*", Options);
    private static readonly Regex Indirect = new(
        @"(?:[>：:]|怎么|如何|怎样|为什么|示范|举例|示例|解释|意思|不要|不许|不用|不必|无需|请勿|禁止|不能|不再|不希望|不想|别)", Options);
    private static readonly Regex English = new(
        @"^(?:please\s+|(?:can|could|would) you\s+|also\s+|and\s+)*(?:save|store|record|note down)\s+(?:this|it|that|these|a note|the (?:plan|above|answer|result|summary|note))\b", Options);

    private static bool IsDirective(string prefix)
    {
        if (Request.IsMatch(prefix)) return true;
        // “总结上文并保存”和“总结上文，并保存”是同一个请求。只截取明确的并列动作，
        // 避免把“如何总结并保存”或“不要总结并保存”拆成用户授权的第二条命令。
        if (Indirect.IsMatch(prefix)) return false;
        var parts = Conjunction.Split(prefix);
        return parts.Length > 1 && Request.IsMatch(parts[^1]);
    }

    internal static bool IsRequested(IReadOnlyList<SidecarChatMessage> messages)
    {
        if (messages.LastOrDefault() is not { Role: ChatAgentRoles.User } current ||
            string.IsNullOrWhiteSpace(current.Content)) return false;
        var text = Quoted.Replace(current.Content, " ");
        if (Refusal.IsMatch(text)) return false;
        foreach (var clause in text.Split(['，', ',', '。', '！', '？', '!', '?', '；', ';', '\n'],
                     StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            if (English.IsMatch(clause)) return true;
            var action = Action.Match(clause);
            if (!action.Success || !IsDirective(clause[..action.Index])) continue;
            var rest = clause[(action.Index + action.Length)..].TrimStart();
            if (rest.StartsWith("的") || rest.StartsWith("过") || rest.StartsWith("了") ||
                rest.StartsWith("功能") || rest.StartsWith("方式") || rest.StartsWith("按钮") ||
                rest.StartsWith("记录") || rest.StartsWith("状态") || rest.StartsWith("失败")) continue;
            if (action.Value is "写入" or "写进" or "写到" or "录入" or "添加到" or "加入" or "放进" or "放到" or "添加至" or "收进" or "记到" or "记入")
            {
                if (!rest.Contains("知识库") && !rest.Contains("笔记") && !rest.Contains("备忘")) continue;
            }
            return true;
        }
        return false;
    }
}
