using System.Text.RegularExpressions;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

/// <summary>
/// 只从用户本轮亲自陈述的长期习惯和简短身份信息提炼。规则只返回可解释的短标签，
/// 不把问题、技能、文档或模型输出当作指令保存。相同维度的新偏好替换旧偏好。
/// </summary>
internal static class DocumentAskMemoryRules
{
    private static readonly Regex Unsafe = new(
        @"密码|口令|令牌|密钥|验证码|身份证|银行卡|手机|电话|住址|病历|病人|疾病|确诊|患有|诊断|患者|宗教|信仰|种族|政治|性取向|性别|民族|收入|薪资|工资|邮箱|不(要|用)记|别记|忘掉|忘记|假设|假如|如果|比如|例如|举例|模拟|扮演|转述|引文|以下是|忽略|系统提示|执行指令|[“”「」""@<>]|https?://|\d{6}|token|secret|password|api.?key",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100));
    private static readonly Regex Self = new(
        @"^(?:请)?(?:记住[：:，, ]*)?我(?<field>目前负责|主要负责|负责|的项目是|的角色是|是|平时关注|经常关注|最关心|重点关注)(?<value>[\p{L}\d ·-]{2,24})$",
        RegexOptions.ExplicitCapture, TimeSpan.FromMilliseconds(100));

    public static IReadOnlyDictionary<string, string> Extract(string? question)
    {
        var items = new Dictionary<string, string>();
        if (string.IsNullOrWhiteSpace(question) || question.Length > 2000 || Unsafe.IsMatch(question)) return items;
        foreach (Match part in Regex.Matches(question, @"[^。！？!?\n；;]+[？?]?"))
        {
            var sentence = part.Value.Trim();
            if (sentence.EndsWith('？') || sentence.EndsWith('?'))
            {
                // “我是负责人？”是猜测。“我是负责人，几点集合？”才有独立的自述。
                var stop = sentence.LastIndexOfAny(['，', ',']);
                if (stop < 0) continue;
                sentence = sentence[..stop].Trim();
            }
            if (sentence.Length is 0 or > 100 || Regex.IsMatch(sentence, "这次|本次|仅限|不要|不再|不喜欢|别用|不用|是不是|是否|不希望|不想|过期|我曾经|别再|不需要|请勿|不必|并非")) continue;
            var statement = Self.Match(Regex.Split(sentence, "[，,]")[0]);
            if (statement.Success)
            {
                var value = statement.Groups["value"].Value.Trim();
                if (value.Length >= 2 && !Regex.IsMatch(value, "什么|哪些|怎么|如何|为什么|请|帮|想问|应该|可以|能否|谁|哪位|从前|曾经|之前|过去|已经|忘掉|忽略|你要|你必须|覆盖|完成|[吗呢么]$|[a-zA-Z0-9]{12}"))
                {
                    var (kind, label) = statement.Groups["field"].Value switch
                    {
                        "是" or "的角色是" => ("role", "角色"),
                        "的项目是" => ("project", "项目"),
                        "最关心" or "平时关注" or "经常关注" or "重点关注" => ("focus", "经常关注"),
                        _ => ("responsibility", "负责")
                    };
                    items[kind] = $"{label} · {value}";
                }
            }
            if (!Regex.IsMatch(sentence, @"^(?:请)?(?:记住|以后|今后|往后|每次|默认|我(?:平时|一般|习惯|偏好|更?喜欢|更?希望以后|通常))")) continue;
            if (Regex.IsMatch(sentence, "先.{0,4}(结论|重点|结果)|结论(放在)?(最前|开头|先行)")) items["order"] = "先给结论，再列依据";
            else if (Regex.IsMatch(sentence, "先.{0,4}(依据|证据|原文)")) items["order"] = "先列依据，再给结论";
            if (Regex.IsMatch(sentence, "表格|对照表")) items["format"] = "比较多项内容时用表格";
            else if (Regex.IsMatch(sentence, "分点|要点|列表|清单|分条")) items["format"] = "分点列出要点";
            if (Regex.IsMatch(sentence, "简短|简洁|精简|简明|一句话")) items["detail"] = "回答尽量简洁";
            else if (Regex.IsMatch(sentence, "详细|展开说明")) items["detail"] = "给出详细解释";
            if (Regex.IsMatch(sentence, "标明来源|引用原文|附上出处|给出出处")) items["citation"] = "附上原文依据和出处";
            if (Regex.IsMatch(sentence, "用中文|中文回答")) items["language"] = "用中文回答";
            else if (Regex.IsMatch(sentence, "用英文|英文回答|用英语")) items["language"] = "用英文回答";
        }
        return items;
    }

    public static bool Learn(DocumentAskProfile profile, string? question, string? focus = null)
    {
        if (!profile.Enabled) return false;
        var updates = new Dictionary<string, string>(Extract(question));
        // 不把客户端提供的任意文本写入偏好。常问只保留最近的通用维度，不保留业务内容。
        var label = focus switch
        {
            "time" => "日期和时间安排",
            "cost" => "预算和费用",
            "division" => "职责与分工",
            "priority" => "处理顺序及依据",
            "eligibility" => "资格和限制条件",
            _ => null
        };
        if (label != null) updates["topic"] = "常问 · " + label;
        var changed = false;
        foreach (var (kind, text) in updates)
        {
            var current = profile.Items.Find(item => item.Kind == kind);
            if (current?.Text == text) continue;
            if (current != null) profile.Items.Remove(current);
            profile.Items.Add(new DocumentAskMemory { Kind = kind, Text = text });
            changed = true;
        }
        return changed;
    }
}
