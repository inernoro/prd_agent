using System.Text.Json.Serialization;

namespace PrdAgent.Core.Models;

/// <summary>仅供编辑者查看的局部变化。正文来自真实版本，位置为该版 UTF-16 偏移。</summary>
public sealed record TextChangeDetail(int Offset, int Index, string Before, string After, bool Undo)
{
    // 网页撤回后，下一次只能接着撤回此版本。不能用任意历史 ID 覆盖当前页。
    [JsonIgnore] public string? NextUndoRevisionId { get; init; }
    // 结构变更的 Index 是控件序号，绝不能按正文片段去恢复。
    public string? Kind { get; init; }
}

/// <summary>客户端只指明范围。用写入前后的正文核实选区外完全相同，再取整行供历史定位。</summary>
public sealed record DocumentChangeRange(int Offset, int BeforeLength, int AfterLength, bool Undo)
{
    public TextChangeDetail? Resolve(string? previous, string current)
    {
        if (previous == null || Offset < 0 || BeforeLength is < 1 or > 8000 || AfterLength is < 1 or > 8000
            || Offset > previous.Length - BeforeLength || Offset > current.Length - AfterLength
            || !previous.AsSpan(0, Offset).SequenceEqual(current.AsSpan(0, Offset))
            || !previous.AsSpan(Offset + BeforeLength).SequenceEqual(current.AsSpan(Offset + AfterLength))
            || previous == current) return null;

        var start = previous.AsSpan(0, Offset).LastIndexOf('\n') + 1;
        var end = previous.IndexOf('\n', Offset + BeforeLength);
        if (end < 0) end = previous.Length;
        if (end - start > 8000 || end - start - BeforeLength + AfterLength > 8000)
        {
            start = Offset;
            end = Offset + BeforeLength;
        }
        return new(start, previous.AsSpan(0, start).Count('\n'), previous[start..end],
            current[start..(end - BeforeLength + AfterLength)], Undo);
    }
}
