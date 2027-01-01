using System.Collections.Concurrent;
using System.Text;
using System.Text.RegularExpressions;
using PrdAgent.Api.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class LogAssetRefRestorerTests
{
    private static readonly Regex Ref = new(@"\[TEXT_COS:([0-9a-f]{64}):(\d+)\]");
    private static string Sha(int i) => i.ToString("x64");

    private static Task<(string Text, int Restored)> Restore(
        string text, Func<string, CancellationToken, Task<(byte[] bytes, string mime)?>> read, List<string> errors) =>
        LogAssetRefRestorer.RestoreAsync(text, Ref, read, (_, a) => Encoding.UTF8.GetString(a.bytes),
            sha => "missing " + sha[^2..], errors, CancellationToken.None);

    [Fact]
    public async Task ReadsManyRefsInParallelWithinTheLimitAndKeepsOrder()
    {
        int running = 0, peak = 0;
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var text = string.Join("|", Enumerable.Range(0, 37).Select(i => $"{i}=[TEXT_COS:{Sha(i)}:9]"));

        var (value, restored) = await Restore(text, async (sha, ct) =>
        {
            var now = Interlocked.Increment(ref running);
            lock (gate) peak = Math.Max(peak, now);
            // 只有真的同时跑到上限才放行。逐个读取会在这里超时失败。
            if (now == LogAssetRefRestorer.MaxParallelReads) gate.TrySetResult();
            await gate.Task.WaitAsync(TimeSpan.FromSeconds(10), ct);
            await Task.Yield();
            Interlocked.Decrement(ref running);
            return (Encoding.UTF8.GetBytes("原文" + Convert.ToInt32(sha[^4..], 16)), "text/plain");
        }, []);

        Assert.Equal(LogAssetRefRestorer.MaxParallelReads, peak);
        Assert.Equal(37, restored);
        Assert.Equal(string.Join("|", Enumerable.Range(0, 37).Select(i => $"{i}=原文{i}")), value);
    }

    [Fact]
    public async Task RepeatedRefIsReadOnceAndMissingRefStaysVisible()
    {
        var reads = new ConcurrentBag<string>();
        var errors = new List<string>();
        var missing = $"[TEXT_COS:{Sha(2)}:5]";
        var (value, restored) = await Restore($"a[TEXT_COS:{Sha(1)}:5]b{missing}c[TEXT_COS:{Sha(1)}:5]d", (sha, _) =>
        {
            reads.Add(sha);
            return Task.FromResult<(byte[] bytes, string mime)?>(sha == Sha(1) ? (Encoding.UTF8.GetBytes("X"), "text/plain") : null);
        }, errors);

        Assert.Equal($"aXb{missing}cXd", value);
        Assert.Equal(2, restored);
        Assert.Equal(2, reads.Count);
        Assert.Equal(["missing 02"], errors);
    }

    [Fact]
    public async Task ReadFailureIsNotReportedAsMissingContent()
    {
        await Assert.ThrowsAsync<IOException>(() =>
            Restore($"[TEXT_COS:{Sha(1)}:5]", (_, _) => throw new IOException("storage down"), []));
    }

    [Fact]
    public void LogTextIsLookedUpOnlyAsTxtAndOtherKindsKeepTheirCandidates()
    {
        foreach (var candidates in new Func<string?, string?, string[]>[]
                     { TencentCosStorage.CandidateExtensions, CloudflareR2Storage.CandidateExtensions })
        {
            Assert.Equal(["txt"], candidates(AppDomainPaths.DomainLogs, AppDomainPaths.TypeLog));
            Assert.Equal(["mp4"], candidates(AppDomainPaths.DomainVideoAgent, AppDomainPaths.TypeVideo));
            Assert.Equal(["png", "jpg", "jpeg", "webp", "gif"], candidates(AppDomainPaths.DomainLogs, AppDomainPaths.TypeImg)[..5]);
            Assert.Contains("ttf", candidates(null, null));
            Assert.Contains("txt", candidates(AppDomainPaths.DomainDefectAgent, AppDomainPaths.TypeLog));
        }
    }
}
