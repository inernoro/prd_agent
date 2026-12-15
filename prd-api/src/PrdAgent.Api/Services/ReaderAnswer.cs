using System.Text.Json;

namespace PrdAgent.Api.Services;

/// <summary>每次只读一个版本。缺少可核实的原句时，不把模型的推断算作依据。</summary>
public sealed record ReaderAnswer(string Answer, string Quote, bool Supported, string Model, DateTime Version)
{
    public static ReaderAnswer? Parse(string output, string source, string model, DateTime version)
    {
        var first = output.IndexOf('{');
        var last = output.LastIndexOf('}');
        if (first < 0 || last <= first) return null;
        try
        {
            using var json = JsonDocument.Parse(output[first..(last + 1)]);
            var root = json.RootElement;
            if (!root.TryGetProperty("answer", out var answer) || answer.ValueKind != JsonValueKind.String ||
                !root.TryGetProperty("quote", out var quote) || quote.ValueKind != JsonValueKind.String ||
                !root.TryGetProperty("supported", out var supported) ||
                supported.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return null;
            var text = answer.GetString()!.Trim();
            var excerpt = quote.GetString()!.Trim();
            // 明确判为缺证时，空答案表示无法作答。保留该判定，不把它误报为服务失败。
            if (!supported.GetBoolean() && text.Length == 0 && excerpt.Length == 0)
                return new("此版本没有足够的原文依据来回答这道题。", "", false, model, version);
            if (text.Length is 0 or > 1200 || excerpt.Length > 1000) return null;
            if (excerpt.Length > 0)
            {
                var original = LocateQuote(source, excerpt);
                if (original == null) return null;
                excerpt = original;
            }
            if (supported.GetBoolean() && excerpt.Length == 0) return null;
            return new(text, excerpt, supported.GetBoolean(), model, version);
        }
        catch (JsonException) { return null; }
    }

    // 数字与汉字间的排版空格容易被模型吞掉。只忽略这种空格，始终展示并补回原文的连续切片。
    private static string? LocateQuote(string source, string quote)
    {
        static bool Han(char c) => c is >= '\u4e00' and <= '\u9fff';
        static string Compact(string text, List<int>? offsets)
        {
            var result = new System.Text.StringBuilder(text.Length);
            for (var i = 0; i < text.Length; i++)
            {
                if (text[i] == ' ' && i > 0 && i + 1 < text.Length &&
                    ((Han(text[i - 1]) && char.IsAsciiDigit(text[i + 1])) ||
                     (char.IsAsciiDigit(text[i - 1]) && Han(text[i + 1])))) continue;
                offsets?.Add(i);
                result.Append(text[i]);
            }
            return result.ToString();
        }

        var positions = new List<int>(source.Length);
        var haystack = Compact(source, positions);
        var needle = Compact(quote, null);
        var start = haystack.IndexOf(needle, StringComparison.Ordinal);
        while (start >= 0)
        {
            var end = start + needle.Length;
            // 不能将「130 分钟」中的数字尾部认作「30 分钟」。
            if (!(char.IsAsciiDigit(needle[0]) && start > 0 && (char.IsAsciiDigit(haystack[start - 1]) || haystack[start - 1] is '.' or '-')) &&
                !(char.IsAsciiDigit(needle[^1]) && end < haystack.Length && (char.IsAsciiDigit(haystack[end]) || haystack[end] == '.')))
                return source[positions[start]..(positions[end - 1] + 1)];
            start = haystack.IndexOf(needle, start + 1, StringComparison.Ordinal);
        }
        return null;
    }

    public static string? Replace(string text, int offset, string? original, string? replacement)
    {
        if (string.IsNullOrWhiteSpace(original) || string.IsNullOrWhiteSpace(replacement)
            || original.Length > 8000 || replacement.Length > 8000 || offset < 0 || offset > text.Length - original.Length
            || !text.AsSpan(offset, original.Length).SequenceEqual(original)) return null;
        return text[..offset] + replacement + text[(offset + original.Length)..];
    }
}
