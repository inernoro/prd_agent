using System.Text;
using System.Text.RegularExpressions;

namespace PrdAgent.Api.Services;

/// <summary>
/// 把日志正文里的存储引用（长文本、图片）换回原文。
/// 一条日志常带几十个引用，逐个等待会累加成几十秒，所以同一批引用并行读取，并限制同时读取的数量。
/// </summary>
public static class LogAssetRefRestorer
{
    public const int MaxParallelReads = 8;

    /// <summary>
    /// 引用的第一个分组必须是 sha256。同一个 sha256 只读一次。
    /// 取不回的引用保留原样，并按从后往前的顺序写入 errors。
    /// </summary>
    public static async Task<(string Text, int Restored)> RestoreAsync(
        string text,
        Regex reference,
        Func<string, CancellationToken, Task<(byte[] bytes, string mime)?>> read,
        Func<Match, (byte[] bytes, string mime), string> render,
        Func<string, string> describeMissing,
        List<string> errors,
        CancellationToken ct)
    {
        var matches = reference.Matches(text);
        if (matches.Count == 0) return (text, 0);

        var shas = matches.Select(m => m.Groups[1].Value).Distinct(StringComparer.Ordinal).ToArray();
        var found = new (byte[] bytes, string mime)?[shas.Length];
        await Parallel.ForEachAsync(
            Enumerable.Range(0, shas.Length),
            new ParallelOptions { MaxDegreeOfParallelism = MaxParallelReads, CancellationToken = ct },
            async (i, token) => found[i] = await read(shas[i], token));
        var bySha = shas.Select((sha, i) => (sha, i)).ToDictionary(x => x.sha, x => found[x.i], StringComparer.Ordinal);

        var restored = 0;
        for (var i = matches.Count - 1; i >= 0; i--)
        {
            var sha = matches[i].Groups[1].Value;
            if (bySha[sha] == null) errors.Add(describeMissing(sha));
            else restored++;
        }

        var sb = new StringBuilder(text.Length);
        var end = 0;
        foreach (Match m in matches)
        {
            sb.Append(text, end, m.Index - end);
            sb.Append(bySha[m.Groups[1].Value] is { } asset ? render(m, asset) : m.Value);
            end = m.Index + m.Length;
        }
        sb.Append(text, end, text.Length - end);
        return (sb.ToString(), restored);
    }
}
