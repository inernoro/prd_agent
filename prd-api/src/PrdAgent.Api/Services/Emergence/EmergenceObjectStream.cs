using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>
/// 一边收模型写的字，一边把写完的对象取出来。一条写完就能落位，不用等全部写完。
/// 不要求外面是数组还是每行一个：凡是带 title 的对象，括号一合上就取走。
/// </summary>
public sealed partial class EmergenceObjectStream
{
    private readonly StringBuilder _text = new();
    private readonly Stack<int> _opens = new();
    private int _at;
    private bool _inString;
    private bool _escaped;

    public List<JsonObject> Append(string chunk)
    {
        _text.Append(chunk);
        var found = new List<JsonObject>();
        for (; _at < _text.Length; _at++)
        {
            var c = _text[_at];
            if (_inString)
            {
                if (_escaped) _escaped = false;
                else if (c == '\\') _escaped = true;
                else if (c == '"') _inString = false;
                continue;
            }
            switch (c)
            {
                // 对象外面的引号是模型在说话，不当作字符串，免得一个落单的引号吞掉后面所有对象
                case '"' when _opens.Count > 0: _inString = true; break;
                case '{': _opens.Push(_at); break;
                case '}' when _opens.Count > 0:
                    var start = _opens.Pop();
                    if (Parse(_text.ToString(start, _at - start + 1)) is { } item) found.Add(item);
                    break;
            }
        }
        return found;
    }

    /// <summary>正在写的那一条写到哪了</summary>
    public (string? Title, string? Description) Draft()
    {
        if (_opens.Count == 0) return (null, null);
        var tail = _text.ToString(_opens.Peek(), _text.Length - _opens.Peek());
        return (Field(tail, "title"), Field(tail, "description"));
    }

    /// <summary>正在写的那一条里，某一栏已经写完的值</summary>
    public string? Written(string name)
    {
        if (_opens.Count == 0) return null;
        var match = Regex.Match(_text.ToString(_opens.Peek(), _text.Length - _opens.Peek()), "\"" + name + "\"\\s*:\\s*\"([^\"]*)\"");
        return match.Success ? match.Groups[1].Value : null;
    }

    private static string? Field(string json, string name)
    {
        var match = Regex.Match(json, $"\"{name}\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)", RegexOptions.Singleline);
        if (!match.Success || match.Groups[1].Value.Length == 0) return null;
        var raw = match.Groups[1].Value;
        try { return JsonSerializer.Deserialize<string>($"\"{HalfEscape().Replace(raw, string.Empty)}\""); }
        catch (JsonException) { return raw; }
    }

    private static JsonObject? Parse(string json)
    {
        try
        {
            var node = JsonNode.Parse(json, documentOptions: new JsonDocumentOptions { AllowTrailingCommas = true }) as JsonObject;
            return node != null && node["title"] is JsonValue title && title.TryGetValue<string>(out var text)
                && !string.IsNullOrWhiteSpace(text) ? node : null;
        }
        catch (JsonException) { return null; }
    }

    [GeneratedRegex(@"\\u[0-9a-fA-F]{0,3}$")]
    private static partial Regex HalfEscape();
}
