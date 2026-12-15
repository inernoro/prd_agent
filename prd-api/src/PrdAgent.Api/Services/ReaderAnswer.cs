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
            if (text.Length is 0 or > 1200 || excerpt.Length > 1000) return null;
            if (excerpt.Length > 0 && !source.Contains(excerpt, StringComparison.Ordinal)) return null;
            if (supported.GetBoolean() && excerpt.Length == 0) return null;
            return new(text, excerpt, supported.GetBoolean(), model, version);
        }
        catch (JsonException) { return null; }
    }

    public static string? Replace(string text, int offset, string? original, string? replacement)
    {
        if (string.IsNullOrWhiteSpace(original) || string.IsNullOrWhiteSpace(replacement)
            || original.Length > 8000 || replacement.Length > 8000 || offset < 0 || offset > text.Length - original.Length
            || !text.AsSpan(offset, original.Length).SequenceEqual(original)) return null;
        return text[..offset] + replacement + text[(offset + original.Length)..];
    }
}
