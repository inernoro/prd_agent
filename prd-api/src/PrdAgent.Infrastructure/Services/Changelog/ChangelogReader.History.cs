using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.GitHub;

namespace PrdAgent.Infrastructure.Services.Changelog;

public sealed partial class ChangelogReader
{
    // The marker is written once at cutover. Later releases advance the boundary
    // only when the matching v-tag points at the prepared child of "through".
    private static readonly Regex HistoryBase = new(
        @"^<!-- changelog-base: ([0-9a-f]{40}) -->\r?$", RegexOptions.Multiline);
    private static readonly Regex HistoryArchive = new(
        @"^<!-- changelog-archive: ([0-9a-f]{64}) -->\n", RegexOptions.Multiline);

    private sealed record HistoryDocument(string Text, string Start, MatchCollection Ranges);

    private static HistoryDocument VerifyArchive(string text)
    {
        text = text.ReplaceLineEndings("\n");
        var marker = HistoryArchive.Match(text);
        if (!marker.Success || marker.NextMatch().Success ||
            !IChangelogSnapshotStore.ComputeHash(text[(marker.Index + marker.Length)..])
                .Equals(marker.Groups[1].Value, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("历史归档缺失或校验值不匹配。");
        // The original body contains examples of version headings. Only the
        // generated prefix belongs to the new range protocol.
        var prefix = text[..marker.Index];
        var bases = HistoryBase.Matches(prefix);
        var ranges = VersionRange.Matches(prefix);
        var versions = ranges.Select(m => m.Groups[1].Value).ToArray();
        var headers = Regex.Matches(prefix, @"^##\s*\[([^\]\n]+)\]", RegexOptions.Multiline)
            .Select(m => m.Groups[1].Value);
        if (bases.Count != 1 || !headers.SequenceEqual(versions.Prepend("未发布")) ||
            versions.Distinct().Count() != versions.Length ||
            ranges.Count != Regex.Count(prefix, "^<!-- changelog-range:", RegexOptions.Multiline) ||
            ranges.Count > 0 && ranges[^1].Groups[2].Value != bases[0].Groups[1].Value)
            throw new InvalidDataException("版本范围缺失或重复。");
        return new HistoryDocument(text, bases[0].Groups[1].Value, ranges);
    }

    private static readonly Regex VersionRange = new(
        @"^## \[([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)\] - \d{4}-\d{2}-\d{2}\r?\n" +
        @"<!-- changelog-range: ([0-9a-f]{40})\.\.([0-9a-f]{40}) -->\r?$", RegexOptions.Multiline);
    private static readonly Regex ConventionalTitle = new(
        @"^(?<type>[a-zA-Z]+)(?:\((?<scope>[^)\r\n]+)\))?!?[:：]\s*(?<subject>.+)$",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);

    private sealed record Revision(string Sha, string? Parent);
    private sealed record Change(string Sha, DateTimeOffset Time, string Title);
    private sealed record VersionHistory(string Source, List<ChangelogRelease> Published,
        List<ChangelogDay> Archived, List<Change> Changes);

    private async Task<CurrentWeekView> FetchCurrentWeekAsync()
    {
        var history = await ReadHistoryAsync(includeChanges: true);
        var view = new CurrentWeekView
        {
            DataSourceAvailable = history != null, Source = history?.Source ?? "none", FetchedAt = DateTime.UtcNow,
        };
        if (history != null)
        {
            // daysLimit/daysOffset count calendar days. Distinct SHAs may have
            // the same title. Only the old rows use the legacy same-day identity.
            var days = new Dictionary<DateOnly, List<ChangelogEntry>>();
            List<ChangelogEntry> Day(DateOnly date)
            {
                if (!days.TryGetValue(date, out var entries)) days[date] = entries = [];
                return entries;
            }

            foreach (var change in history.Changes.OrderByDescending(c => c.Time).ThenBy(c => c.Sha, StringComparer.Ordinal))
            {
                var match = ConventionalTitle.Match(change.Title);
                var scope = match.Groups["scope"].Value;
                Day(DateOnly.FromDateTime(change.Time.ToOffset(TimeSpan.FromHours(8)).DateTime)).Add(new ChangelogEntry
                {
                    Type = match.Success ? match.Groups["type"].Value.ToLowerInvariant() : "chore",
                    Module = string.IsNullOrWhiteSpace(scope) ? "project" : scope,
                    Description = match.Success ? match.Groups["subject"].Value : change.Title,
                    CommitSha = change.Sha,
                });
            }
            foreach (var day in history.Archived.GroupBy(d => d.Date))
                Day(day.Key).AddRange(day.SelectMany(d => d.Entries).DistinctBy(BuildEntryKey));
            view.Fragments = days.OrderByDescending(pair => pair.Key)
                .Select(pair => new ChangelogFragment
                {
                    Date = pair.Key, FileName = $"history-{pair.Key:yyyy-MM-dd}", Entries = pair.Value,
                }).ToList();
        }
        ApplyUnreleasedDateRange(view);
        return view;
    }

    private async Task<ReleasesView> FetchReleasesAsync(int limit)
    {
        var history = await ReadHistoryAsync(includeChanges: false);
        return new ReleasesView
        {
            DataSourceAvailable = history != null, Source = history?.Source ?? "none",
            FetchedAt = DateTime.UtcNow, Releases = history?.Published.Take(limit).ToList() ?? [],
        };
    }

    private async Task<VersionHistory?> ReadHistoryAsync(bool includeChanges)
    {
        // Do not mix a local checkout and a different remote branch in one snapshot.
        var root = ResolveLocalRoot();
        using var activity = new Activity("changelog.history").Start();
        try
        {
            string? pinned = null;
            if (root != null && !HasUsableGitMetadata(root))
            {
                // Old, read-only exports have no Git range. A mounted checkout
                // without .git must read *both* inputs from the configured ref.
                if (!includeChanges)
                {
                    var export = await File.ReadAllTextAsync(Path.Combine(root, "CHANGELOG.md"));
                    if (!export.Contains("<!-- changelog-"))
                        return new VersionHistory("local", ParseChangelogMarkdown(export, 0), [], []);
                }
                root = null;
            }
            if (root != null)
            {
                try
                {
                    var info = (await GitAsync(root, "rev-parse", "--is-shallow-repository", "HEAD"))
                        .Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
                    if (info.Length != 2 || info[0] is not ("true" or "false"))
                        throw new InvalidDataException("本地 Git 元数据不完整。");
                    pinned = Sha(info[1]);
                    if (info[0] == "true") root = null;
                }
                catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or IOException or InvalidDataException)
                {
                    _logger.LogWarning("[Changelog] 本地 Git 不可读取，改用远端固定提交。trace={Trace} error={Error}",
                        activity.TraceId, ex.GetType().Name);
                    root = null;
                }
            }
            var local = root != null;
            var source = local ? "local" : "github";
            var client = local ? null : CreateGitHubClient();
            var head = pinned ?? (await RemoteRevisionAsync(client!, GetGitHubBranch(), false))!.Sha;
            var (text, start, ranges) = local
                ? VerifyArchive(await GitAsync(root!, "show", $"{head}:CHANGELOG.md"))
                : await ReadGitHubAsync(client!, "archive", $"{GetGitHubRawBase()}/{GetGitHubOwner()}/{GetGitHubRepo()}/{head}/CHANGELOG.md",
                    VerifyArchive);
            var releases = ParseChangelogMarkdown(text, 0);
            if (releases.FirstOrDefault()?.Version != "未发布")
                throw new InvalidDataException("更新记录缺少可核对的 Git 起点。");

            var pending = releases[0].Days;

            // The preparation commit can be pushed before its tag. During that
            // window its rows still belong to pending and its notes stay private.
            var published = releases.Where(r => r.Version != "未发布").ToList();
            if (ranges.Count > 0)
            {
                var range = ranges[0].Groups;
                var version = range[1].Value;
                if (published.FirstOrDefault()?.Version != version)
                    throw new InvalidDataException("最新版本缺少对应范围。");
                var tag = $"refs/tags/v{version}";
                var tagged = local ? await LocalTagAsync(root!, tag)
                                   : await RemoteRevisionAsync(client!, tag, true);
                if (tagged == null)
                {
                    start = range[2].Value;
                    pending.AddRange(published[0].Days);
                    published.RemoveAt(0);
                }
                else
                {
                    // A sibling commit may share the expected parent. Check the
                    // exact revision that wrote this branch's version document.
                    var author = local
                        ? Sha((await GitAsync(root!, "log", "-1", "--format=%H", head, "--", "CHANGELOG.md")).TrimEnd())
                        : (await RemoteRevisionAsync(client!, head, false, document: true))!.Sha;
                    if (tagged.Parent != range[3].Value || tagged.Sha != author)
                        throw new InvalidDataException("版本标签不属于备料提交。");
                    start = tagged.Sha;
                }
            }
            // The timeline renders rows by date. Keep reviewed user-facing
            // notes visible even for versions with no historical Markdown rows.
            if (!includeChanges)
            {
                var versions = ranges.Select(m => m.Groups[1].Value).ToHashSet();
                foreach (var release in published.Where(r => versions.Contains(r.Version)))
                {
                    if (release.ReleaseDate is not { } date || release.Highlights.Count == 0) continue;
                    release.Days.Insert(0, new ChangelogDay
                    {
                        Date = date,
                        Entries = release.Highlights.Select(note => new ChangelogEntry
                        {
                            Type = "release", Module = $"v{release.Version}", Description = note,
                        }).ToList(),
                    });
                }
            }
            var changes = new List<Change>();
            if (includeChanges && start != head)
                changes = local ? await LocalChangesAsync(root!, start, head)
                                : await RemoteChangesAsync(client!, start, head);
            return new VersionHistory(source, published, pending, changes);
        }
        catch (Exception ex)
        {
            // The SWR layer retains the complete snapshot on *any* bad page.
            _logger.LogError("[Changelog] 版本范围读取失败 source={Source} trace={Trace} error={Error}",
                root == null ? "github" : "local", activity.TraceId, ex.GetType().Name);
            return null;
        }
    }

    private static string Sha(string? value) =>
        value != null && Regex.IsMatch(value, @"\A[0-9a-f]{40}\z") ? value :
            throw new InvalidDataException("Git 提交标识无效。");

    private static async Task<string> GitAsync(string root, params string[] args)
    {
        var info = new ProcessStartInfo("git")
        {
            WorkingDirectory = root, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, UseShellExecute = false, CreateNoWindow = true,
        };
        foreach (var arg in args) info.ArgumentList.Add(arg);
        using var process = Process.Start(info) ?? throw new IOException("无法启动 Git。");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        using var onTimeout = timeout.Token.Register(() => { try { process.Kill(true); } catch (InvalidOperationException) { } });
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync(timeout.Token);
        await stderr;
        if (process.ExitCode != 0) throw new InvalidDataException($"Git {args[0]} 读取失败。");
        return await stdout;
    }

    private static async Task<Revision?> LocalTagAsync(string root, string tag)
    {
        var value = await GitAsync(root, "for-each-ref", "--format=%(refname)", tag);
        if (value.Length == 0) return null;
        var parts = (await GitAsync(root, "show", "-s", "--format=%H %P", tag + "^{commit}")).TrimEnd().Split(' ');
        if (parts.Length != 2) throw new InvalidDataException("备料提交必须只有一个父提交。");
        return new Revision(Sha(parts[0]), Sha(parts[1]));
    }

    private static async Task<List<Change>> LocalChangesAsync(string root, string start, string head)
    {
        await GitAsync(root, "merge-base", "--is-ancestor", start, head);
        var log = await GitAsync(root, "log", "--no-merges", "-z", "--format=%H%x00%cI%x00%B", $"{start}..{head}");
        var fields = log.Split('\0');
        if (fields.Length % 3 != 1 || fields[^1] != "") throw new InvalidDataException("Git 输出被截断。");
        var changes = new List<Change>();
        for (var i = 0; i < fields.Length - 1; i += 3)
            changes.Add(new Change(Sha(fields[i]), DateTimeOffset.Parse(fields[i + 1], CultureInfo.InvariantCulture),
                FirstLine(fields[i + 2])));
        return changes;
    }

    private static string FirstLine(string message)
    {
        var end = message.IndexOfAny(['\r', '\n']);
        var title = (end == -1 ? message : message[..end]).Trim();
        return title.Length == 0 ? "(无标题)" : title;
    }

    private string RepoApi => $"{GetGitHubApiBase()}/repos/{GetGitHubOwner()}/{GetGitHubRepo()}";

    private async Task<Revision?> RemoteRevisionAsync(HttpClient client, string reference, bool tag, bool document = false)
    {
        var url = $"{RepoApi}/commits?sha={Uri.EscapeDataString(reference)}&per_page=1";
        if (document) url += "&path=CHANGELOG.md";
        return await ReadGitHubAsync<Revision?>(client, tag ? "tag" : document ? "version" : "head", url, body =>
        {
            using var doc = JsonDocument.Parse(body);
            var commit = doc.RootElement[0];
            var parents = commit.GetProperty("parents");
            return new Revision(Sha(commit.GetProperty("sha").GetString()),
                parents.GetArrayLength() == 1 ? Sha(parents[0].GetProperty("sha").GetString()) : null);
        }, missingTag: tag);
    }

    private async Task<List<Change>> RemoteChangesAsync(HttpClient client, string start, string head)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var changes = new List<Change>();
        int? expected = null;
        for (var page = 1; ; page++)
        {
            var url = $"{RepoApi}/compare/{start}...{head}?per_page=100&page={page}";
            var complete = await ReadGitHubAsync(client, "compare", url, body =>
            {
                using var doc = JsonDocument.Parse(body);
                var root = doc.RootElement;
                expected ??= root.GetProperty("total_commits").GetInt32();
                var count = seen.Count;
                if (root.GetProperty("status").GetString() != "ahead" ||
                    root.GetProperty("merge_base_commit").GetProperty("sha").GetString() != start ||
                    root.GetProperty("total_commits").GetInt32() != expected)
                    throw new InvalidDataException("比较范围在翻页时发生变化。");
                foreach (var item in root.GetProperty("commits").EnumerateArray())
                {
                    var sha = Sha(item.GetProperty("sha").GetString());
                    if (!seen.Add(sha)) throw new InvalidDataException("比较结果出现重复提交。");
                    if (item.GetProperty("parents").GetArrayLength() > 1) continue;
                    var commit = item.GetProperty("commit");
                    changes.Add(new Change(sha, commit.GetProperty("committer").GetProperty("date").GetDateTimeOffset(),
                        FirstLine(commit.GetProperty("message").GetString() ?? "")));
                }
                if (seen.Count <= count || seen.Count > expected || seen.Count == expected && !seen.Contains(head))
                    throw new InvalidDataException("比较结果不完整。");
                return seen.Count == expected;
            });
            if (complete) return changes;
        }
    }

    // 只提取 GitHub 的固定原因类别和有界数值。错误正文、自由文本头和私有提交都不能进入日志。
    private static object GitHubFailure(HttpResponseMessage response, string body)
    {
        long? Number(string name)
        {
            if (!response.Headers.TryGetValues(name, out var values) ||
                values.FirstOrDefault() is not { Length: <= 10 } value) return null;
            return long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n : null;
        }

        var retry = response.Headers.RetryAfter;
        return new
        {
            reason = GitHubReason(response, body),
            limit = Number("X-RateLimit-Limit"), remaining = Number("X-RateLimit-Remaining"),
            resetUnix = Number("X-RateLimit-Reset"),
            retryAfterSeconds = retry?.Delta?.TotalSeconds, retryAfterUtc = retry?.Date?.UtcDateTime,
        };
    }

    private static string GitHubReason(HttpResponseMessage response, string body)
    {
        switch (response.StatusCode)
        {
            case HttpStatusCode.TooManyRequests: return "rate_limit";
            case HttpStatusCode.Unauthorized: return "authentication_failed";
            case HttpStatusCode.NotFound: return "not_found";
            case HttpStatusCode.Forbidden: break;
            default: return (int)response.StatusCode >= 500 ? "upstream_unavailable" : "request_rejected";
        }
        if (GitHubRateLimit.IsExhausted(response)) return "rate_limit";
        // 403 也可能只有结构化 message，没有限流头。未知原因不能推断为权限不足。
        if (body.Length is > 0 and <= 16384)
        {
            try
            {
                using var doc = JsonDocument.Parse(body);
                if (doc.RootElement.ValueKind == JsonValueKind.Object &&
                    doc.RootElement.TryGetProperty("message", out var message) && message.ValueKind == JsonValueKind.String)
                {
                    var text = message.GetString()!;
                    if (text.Contains("rate limit", StringComparison.OrdinalIgnoreCase)) return "rate_limit";
                    if (text.StartsWith("Resource not accessible", StringComparison.OrdinalIgnoreCase))
                        return "permission_denied";
                }
            }
            catch (JsonException) { /* 不用错误正文的解析异常覆盖原始 HTTP 失败。 */ }
        }
        return "forbidden";
    }

    // A bounded, allowlisted receipt is written before the response is returned.
    // Never store authentication, commit bodies, or an untrusted upstream error.
    private async Task<T> ReadGitHubAsync<T>(HttpClient client, string operation, string url,
        Func<string, T> parse, bool missingTag = false)
    {
        using var request = CreateGitHubApiRequest(HttpMethod.Get, url);
        var audit = new ApiRequestLog
        {
            Id = Guid.NewGuid().ToString("N"), RequestId = Activity.Current?.TraceId.ToString() ?? Guid.NewGuid().ToString("N"),
            StartedAt = DateTime.UtcNow, Direction = "outbound", Method = "GET", Path = $"/changelog/github/{operation}",
            TargetHost = request.RequestUri!.Host, AppId = "changelog", Status = "failed",
        };
        var stage = "send";
        string? upstreamId = null;
        string? digest = null;
        object? failure = null;
        try
        {
            using var response = await client.SendAsync(request);
            audit.StatusCode = (int)response.StatusCode;
            audit.ResponseContentType = response.Content.Headers.ContentType?.MediaType;
            if (response.Headers.TryGetValues("X-GitHub-Request-Id", out var ids) &&
                ids.FirstOrDefault() is { } id && Regex.IsMatch(id, @"\A[0-9a-fA-F:]{1,96}\z")) upstreamId = id;
            stage = "body";
            var body = await response.Content.ReadAsStringAsync();
            audit.ResponseBodyBytes = Encoding.UTF8.GetByteCount(body);
            digest = IChangelogSnapshotStore.ComputeHash(body);
            stage = "status";
            if (!response.IsSuccessStatusCode) failure = GitHubFailure(response, body);
            if (missingTag && response.StatusCode == HttpStatusCode.NotFound)
            {
                stage = "untagged";
                audit.Status = "completed";
                return default!;
            }
            response.EnsureSuccessStatusCode();
            stage = "parse";
            var parsed = parse(body);
            stage = "complete";
            audit.Status = "completed";
            return parsed;
        }
        catch (Exception ex)
        {
            audit.ErrorCode = ex.GetType().Name;
            throw;
        }
        finally
        {
            audit.EndedAt = DateTime.UtcNow;
            audit.DurationMs = (long)(audit.EndedAt.Value - audit.StartedAt).TotalMilliseconds;
            audit.ResponseBodyTruncated = audit.StatusCode != 0;
            audit.ResponseBody = JsonSerializer.Serialize(new
            {
                stage, upstreamId, digest, failure, target = IChangelogSnapshotStore.ComputeHash(url),
                timeoutSeconds = client.Timeout.TotalSeconds, omitted = "private repository content",
                build = typeof(ChangelogReader).Assembly.GetName().Version?.ToString(),
            });
            if (_snapshotStore != null)
            {
                using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                try { await _snapshotStore.RecordSourceAsync(audit, deadline.Token); }
                catch (Exception ex)
                {
                    _logger.LogError("[Changelog] GitHub 读取审计写入失败 trace={Trace} error={Error}",
                        audit.RequestId, ex.GetType().Name);
                }
            }
        }
    }
}
