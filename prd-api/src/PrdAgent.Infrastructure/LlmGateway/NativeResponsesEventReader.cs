using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace PrdAgent.Infrastructure.LlmGateway;

/// <summary>原生 Responses 事件边界，按 UTF-8 增量解码，兼容跨块、CRLF 和多行 SSE。</summary>
public abstract class NativeResponsesEventReader(bool streaming)
{
    private const int MaxEventChars = 4 * 1024 * 1024;
    private readonly Decoder _decoder = Encoding.UTF8.GetDecoder();
    private readonly StringBuilder _line = new();
    private readonly StringBuilder _data = new();
    private bool _overflow;
    public void Append(ReadOnlySpan<byte> bytes)
    {
        var chars = new char[Encoding.UTF8.GetMaxCharCount(bytes.Length)];
        var count = _decoder.GetChars(bytes, chars, false);
        for (var i = 0; i < count; i++)
        {
            var c = chars[i];
            if (streaming && c == '\n') { ConsumeLine(); continue; }
            if (_line.Length < MaxEventChars) _line.Append(c);
            else _overflow = true;
        }
    }

    /// <summary>非流式缓冲路径：整份 body 都在手里，直接解析，不受逐字累积的字符上限约束。</summary>
    public void ObserveBufferedBody(ReadOnlySpan<byte> body) =>
        Observe(Encoding.UTF8.GetString(body), false);

    public void Complete()
    {
        if (streaming) { ConsumeLine(); ConsumeEvent(); }
        else if (!_overflow) Observe(_line.ToString(), false);
    }

    private void ConsumeLine()
    {
        var line = _line.ToString().TrimEnd('\r');
        _line.Clear();
        if (line.Length == 0) { ConsumeEvent(); return; }
        if (!line.StartsWith("data:", StringComparison.Ordinal)) return;
        if (_data.Length + line.Length > MaxEventChars) { _overflow = true; return; }
        if (_data.Length > 0) _data.Append('\n');
        _data.Append(line.AsSpan(5).TrimStart(' '));
    }

    private void ConsumeEvent()
    {
        if (!_overflow && _data.Length > 0) Observe(_data.ToString(), true);
        _data.Clear();
        _overflow = false;
    }

    private void Observe(string json, bool isEvent)
    {
        try
        {
            if (JsonNode.Parse(json) is JsonObject root) OnResponse(root, isEvent);
        }
        catch (JsonException) { }
        catch (InvalidOperationException) { }
    }

    protected abstract void OnResponse(JsonObject root, bool isEvent);
}
