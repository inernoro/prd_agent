using System.Diagnostics;
using System.Net;
using System.Text.Json;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.Changelog;
using Xunit;

namespace PrdAgent.Tests;

public sealed class ChangelogHistoryTests : IDisposable
{
    private readonly string _root = Directory.CreateTempSubdirectory("history-").FullName;
    public void Dispose() => Directory.Delete(_root, recursive: true);

    private static string Hash(int n) => n.ToString("x40");
    private static string Archive(string start)
    {
        const string rows = "### 2026-01-01\n| fix | web | 旧记录 |\n| fix | web | 旧记录 |\n\n## [1.0.0] - 2025-01-01\n";
        var hash = IChangelogSnapshotStore.ComputeHash(rows).ToLowerInvariant();
        return $"# 更新\n<!-- changelog-base: {start} -->\n\n## [未发布]\n\n<!-- changelog-archive: {hash} -->\n{rows}";
    }

    private string Git(params string[] args)
    {
        var info = new ProcessStartInfo("git") { WorkingDirectory = _root, RedirectStandardOutput = true };
        foreach (var arg in args) info.ArgumentList.Add(arg);
        using var proc = Process.Start(info)!;
        var text = proc.StandardOutput.ReadToEnd();
        proc.WaitForExit();
        Assert.Equal(0, proc.ExitCode);
        return text.Trim();
    }

    private ChangelogReader Reader(Fixture source, string branch = "main",
        Action<Dictionary<string, string?>>? configure = null)
    {
        var settings = new Dictionary<string, string?>
        {
            ["Changelog:RootPath"] = _root, ["Changelog:GitHubBranch"] = branch,
            ["Changelog:GitHubApiBase"] = "https://api.example.invalid",
            ["Changelog:GitHubRawBase"] = "https://raw.example.invalid",
            ["Changelog:GitHubToken"] = "sensitive-fixture",
        };
        configure?.Invoke(settings);
        var config = new ConfigurationBuilder().AddInMemoryCollection(settings).Build();
        return new ChangelogReader(new MemoryCache(new MemoryCacheOptions()), config, source, source,
            NullLogger<ChangelogReader>.Instance, source);
    }

    private static void ConfigurePreview(Dictionary<string, string?> settings)
    {
        settings["CDS_PROJECT_ID"] = "prd-agent";
        settings.Remove("Changelog:GitHubApiBase");
        settings.Remove("Changelog:GitHubRawBase");
    }

    [Theory]
    [InlineData(null, null, null)]
    [InlineData("Changelog:PreviewGitHubToken", "preview-fixture", "preview-fixture")]
    [InlineData("CDS_PROJECT_ID", "", "sensitive-fixture")]
    [InlineData("Changelog:GitHubOwner", "other", "sensitive-fixture")]
    [InlineData("Changelog:GitHubRepo", "private", "sensitive-fixture")]
    [InlineData("Changelog:GitHubApiBase", "https://api.example.invalid", "sensitive-fixture")]
    [InlineData("Changelog:GitHubRawBase", "https://raw.example.invalid", "sensitive-fixture")]
    public async Task Preview_SelectsCredentialsBeforeReadingHeadArchiveAndEveryPage(
        string? key, string? value, string? expected)
    {
        var source = new Fixture();
        var reader = Reader(source, "feature/history", settings =>
        {
            ConfigurePreview(settings);
            if (key != null) settings[key] = value;
        });
        Assert.True((await reader.GetCurrentWeekAsync(true)).DataSourceAvailable);
        Assert.Equal(13, source.Authorization.Count); // head, archive, 11 compare pages
        Assert.All(source.Authorization, header => Assert.Equal(expected == null ? null : $"Bearer {expected}", header));
        Assert.DoesNotContain("-fixture", JsonSerializer.Serialize(source.Audits));
    }

    [Fact]
    public async Task Preview_RejectedDedicatedTokenDoesNotRetryAnonymously()
    {
        var source = new Fixture { ErrorResponse = new HttpResponseMessage(HttpStatusCode.Unauthorized) };
        var reader = Reader(source, "feature/history", settings =>
        {
            ConfigurePreview(settings);
            settings["Changelog:PreviewGitHubToken"] = "preview-fixture";
        });
        Assert.False((await reader.GetReleasesAsync(100, true)).DataSourceAvailable);
        Assert.Equal("Bearer preview-fixture", Assert.Single(source.Authorization));
        Assert.Equal(401, Assert.Single(source.Audits).StatusCode);
    }

    [Fact]
    public async Task ActualGit_PreparedBlockStaysPendingUntilTag_ThenUsesNextRange()
    {
        Git("init", "-q");
        Git("config", "user.name", "Fixture");
        Git("config", "user.email", "fixture@example.invalid");
        Git("config", "commit.gpgsign", "false");
        Git("commit", "--allow-empty", "-qm", "fix: 归档前");
        var start = Git("rev-parse", "HEAD");
        var path = Path.Combine(_root, "CHANGELOG.md");
        File.WriteAllText(path, Archive(start));
        Git("add", "CHANGELOG.md");
        Git("commit", "-qm", "feat(map): 新功能 (#15)", "-m", "不可出现在公开摘要的内部正文");
        var through = Git("rev-parse", "HEAD");
        var reader = Reader(new Fixture());
        var first = await reader.GetCurrentWeekAsync(true);
        Assert.True(first.DataSourceAvailable);
        var entries = first.Fragments.SelectMany(f => f.Entries).ToArray();
        Assert.Equal(2, entries.Length);
        var change = Assert.Single(entries, e => e.CommitSha != null);
        Assert.Equal("feat", change.Type);
        Assert.Equal("map", change.Module);
        Assert.Equal("新功能 (#15)", change.Description);
        Assert.Equal(through, change.CommitSha);
        File.WriteAllText(path, Archive(start).Replace("## [未发布]\n",
            $"## [未发布]\n\n## [2.0.0] - 2026-01-02\n<!-- changelog-range: {start}..{through} -->\n> - 更新说明\n"));
        Git("commit", "-am", "docs(release): 备料");
        var untagged = await reader.GetReleasesAsync(20, true);
        Assert.Equal("1.0.0", Assert.Single(untagged.Releases).Version);
        Assert.Contains((await reader.GetCurrentWeekAsync(true)).Fragments.SelectMany(f => f.Entries),
            e => e.Description == "旧记录");
        Git("tag", "-a", "v2.0.0", "-m", "fixture");
        var tagged = await reader.GetReleasesAsync(20, true);
        Assert.Equal("2.0.0", tagged.Releases[0].Version);
        Assert.Equal("更新说明", Assert.Single(tagged.Releases[0].Highlights));
        Assert.Equal("更新说明", Assert.Single(tagged.Releases[0].Days[0].Entries).Description);
        var empty = await reader.GetCurrentWeekAsync(true);
        Assert.True(empty.DataSourceAvailable);
        Assert.Empty(empty.Fragments);
        Git("commit", "--allow-empty", "-qm", "fix: 下一轮");
        var next = await reader.GetCurrentWeekAsync(true);
        Assert.Equal("下一轮", Assert.Single(Assert.Single(next.Fragments).Entries).Description);
    }

    [Fact]
    public async Task Compare_PinsElevenPages_GroupsInChinaTimeAndPersistsSafeEvidence()
    {
        var source = new Fixture();
        var view = await Reader(source).GetCurrentWeekAsync(true);
        Assert.True(view.DataSourceAvailable);
        Assert.Equal(11, source.Pages);
        Assert.Equal(2, view.Fragments.Count);
        var live = view.Fragments[0];
        Assert.Equal(new DateOnly(2026, 1, 2), live.Date);
        Assert.Equal(1001, live.Entries.Count);
        Assert.Equal(1001, live.Entries.Select(e => e.CommitSha).Distinct().Count());
        Assert.All(live.Entries, e => Assert.Equal("更新 (#99)", e.Description));
        Assert.Equal(13, source.Audits.Count);
        Assert.All(source.Audits, a =>
        {
            Assert.Equal("completed", a.Status);
            Assert.DoesNotContain("sensitive-fixture", JsonSerializer.Serialize(a));
            Assert.DoesNotContain("internal-body", JsonSerializer.Serialize(a));
        });
        Assert.Single(source.Audits.Select(a => a.RequestId).Distinct());
    }

    [Fact]
    public async Task MountedArchiveWithoutGit_UsesOnlyTheRemoteRevision()
    {
        File.WriteAllText(Path.Combine(_root, "CHANGELOG.md"), Archive(Hash(88)).Replace("旧记录", "本地旧副本"));
        var source = new Fixture();
        var reader = Reader(source);
        var view = await reader.GetCurrentWeekAsync(true);
        Assert.Equal("github", view.Source);
        Assert.Equal("旧记录", Assert.Single(view.Fragments.Last().Entries).Description);
        var releases = await reader.GetReleasesAsync(20, true);
        Assert.Equal("github", releases.Source);
        Assert.Equal("1.0.0", Assert.Single(releases.Releases).Version);
    }

    [Fact]
    public async Task PendingSnapshotKey_IsolatesConfiguredBranchesEvenOnFailure()
    {
        var source = new Fixture { Failure = "failed" };
        foreach (var branch in new[] { "main", "preview/A", "preview/B", "preview/A" })
            Assert.False((await Reader(source, branch).GetCurrentWeekAsync(true)).DataSourceAvailable);
        Assert.Equal(4, source.Lookups.Count);
        Assert.Equal(3, source.Lookups.Distinct().Count());
        Assert.Equal(source.Lookups[1], source.Lookups[3]);
        Assert.Equal("changelog:current-week", source.Lookups[0]);
    }

    [Theory]
    [InlineData("missing-range")]
    [InlineData("damaged-archive")]
    [InlineData("failed")]
    [InlineData("short")]
    [InlineData("duplicate")]
    [InlineData("diverged")]
    [InlineData("truncated")]
    public async Task BrokenRange_RetainsCompleteSnapshot(string failure)
    {
        var source = new Fixture();
        var reader = Reader(source);
        var before = await reader.GetCurrentWeekAsync(true);
        Assert.True(before.DataSourceAvailable);
        source.Failure = failure;
        var after = await reader.GetCurrentWeekAsync(true);
        Assert.Same(before, after);
        Assert.Equal(1, source.Writes);
        Assert.Equal("failed", source.Audits.Last().Status);
        Assert.DoesNotContain("sensitive-fixture", JsonSerializer.Serialize(source.Audits));
    }

    [Theory]
    [InlineData(403, "blocked", "0", null, "rate_limit")]
    [InlineData(403, "blocked", "32", "90", "rate_limit")]
    [InlineData(403, "You have exceeded a secondary rate limit.", null, null, "rate_limit")]
    [InlineData(403, "Resource not accessible by integration", "32", null, "permission_denied")]
    [InlineData(403, "unknown", "sensitive-fixture", null, "forbidden")]
    [InlineData(429, "blocked", null, null, "rate_limit")]
    [InlineData(401, "Bad credentials", null, null, "authentication_failed")]
    [InlineData(503, "unavailable", "0", "90", "upstream_unavailable")]
    public async Task FailedGitHubRead_PersistsOnlyBoundedDiagnostics(int status, string message,
        string? remaining, string? retryAfter, string reason)
    {
        var response = new HttpResponseMessage((HttpStatusCode)status)
        {
            Content = new StringContent(JsonSerializer.Serialize(new
            {
                message = message + " sensitive-fixture", errors = new[] { new { token = "sensitive-fixture" } },
            })),
        };
        if (remaining != null) response.Headers.TryAddWithoutValidation("X-RateLimit-Remaining", remaining);
        if (retryAfter != null) response.Headers.TryAddWithoutValidation("Retry-After", retryAfter);
        response.Headers.Add("X-RateLimit-Reset", "1790000000");
        response.Headers.Add("X-RateLimit-Limit", "5000");
        response.Headers.Add("Set-Cookie", "key=sensitive-fixture");
        var source = new Fixture { ErrorResponse = response };
        Assert.False((await Reader(source).GetCurrentWeekAsync(true)).DataSourceAvailable);
        var audit = Assert.Single(source.Audits);
        Assert.Equal("failed", audit.Status);
        Assert.Equal(status, audit.StatusCode);
        Assert.DoesNotContain("sensitive-fixture", JsonSerializer.Serialize(audit));
        using var receipt = JsonDocument.Parse(audit.ResponseBody!);
        var error = receipt.RootElement.GetProperty("failure");
        Assert.Equal(reason, error.GetProperty("reason").GetString());
        Assert.Equal(5000, error.GetProperty("limit").GetInt32());
        Assert.Equal(1790000000, error.GetProperty("resetUnix").GetInt64());
        Assert.Equal(long.TryParse(remaining, out var n) ? n : null, error.GetProperty("remaining").Deserialize<long?>());
        Assert.Equal(retryAfter == null ? null : 90L, error.GetProperty("retryAfterSeconds").Deserialize<long?>());
    }

    private sealed class Fixture : HttpMessageHandler, IHttpClientFactory, IHostEnvironment, IChangelogSnapshotStore
    {
        public string EnvironmentName { get; set; } = "Development";
        public string ApplicationName { get; set; } = "Tests";
        public string ContentRootPath { get; set; } = AppContext.BaseDirectory;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
        public HttpClient CreateClient(string name) => new(this, false);
        public List<ApiRequestLog> Audits { get; } = [];
        public List<string?> Authorization { get; } = [];
        public List<string> Lookups { get; } = [];
        public int Pages { get; private set; }
        public int Writes { get; private set; }
        public string? Failure { get; set; }
        public HttpResponseMessage? ErrorResponse { get; init; }

        public Task RecordSourceAsync(ApiRequestLog audit, CancellationToken ct)
        {
            Audits.Add(audit);
            return Task.CompletedTask;
        }
        public Task<ChangelogSnapshot?> GetAsync(string key, CancellationToken ct = default)
        {
            Lookups.Add(key);
            return Task.FromResult<ChangelogSnapshot?>(null);
        }
        public Task<bool> UpsertIfChangedAsync(string key, string payloadJson, string contentHash,
            string source, DateTime fetchedAt, CancellationToken ct = default)
        {
            Writes++;
            return Task.FromResult(true);
        }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            static Task<HttpResponseMessage> Reply(string text, HttpStatusCode code = HttpStatusCode.OK) =>
                Task.FromResult(new HttpResponseMessage(code) { Content = new StringContent(text) });
            Authorization.Add(request.Headers.Authorization?.ToString());
            if (ErrorResponse != null) return Task.FromResult(ErrorResponse);
            var uri = request.RequestUri!;
            if (uri.AbsolutePath.EndsWith("/commits", StringComparison.Ordinal))
                return Reply(JsonSerializer.Serialize(new[] { new { sha = Hash(1001), parents = Array.Empty<object>() } }));
            if (uri.AbsolutePath.EndsWith($"/{Hash(1001)}/CHANGELOG.md", StringComparison.Ordinal))
            {
                var archive = Archive(Hash(0));
                return Reply(Failure switch
                {
                    "damaged-archive" => archive[..^20],
                    "missing-range" => archive.Replace("## [未发布]", "## [未发布]\n\n## [2.0.0] - 2026-01-02"),
                    _ => archive,
                });
            }
            Assert.EndsWith($"/compare/{Hash(0)}...{Hash(1001)}", uri.AbsolutePath);
            var page = int.Parse(uri.Query.Split("page=").Last());
            Pages++;
            if (page == 2 && Failure == "failed") return Reply("sensitive-fixture", HttpStatusCode.Forbidden);
            if (page == 2 && Failure == "truncated") return Reply("{");
            var first = page == 2 && Failure == "duplicate" ? 1 : (page - 1) * 100 + 1;
            var count = page == 2 && Failure == "short" ? 0 : Math.Min(100, 1002 - first);
            var commits = Enumerable.Range(first, count).Select(i => new
            {
                sha = Hash(i), parents = new[] { new { sha = Hash(i - 1) } },
                commit = new { message = "fix(map): 更新 (#99)\n\ninternal-body", committer = new { date = "2026-01-01T17:00:00Z" } },
            });
            return Reply(JsonSerializer.Serialize(new
            {
                status = Failure == "diverged" ? "diverged" : "ahead",
                merge_base_commit = new { sha = Hash(0) }, total_commits = 1001, commits,
            }));
        }
    }
}
