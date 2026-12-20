using System.Net;
using System.Text;
using System.Text.Json;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.GitHub;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public class QuickCreationGitHubTests
{
    private static readonly QuickCreationGitHubSource Source =
        new("owner", "map", "work/docs", "产品/README.md", new string('a', 40));

    private static JsonElement Payload(string text = "项目简介", string? sha = null, string? path = null,
        string type = "file", string? content = null, long? size = null) => JsonSerializer.SerializeToElement(new
    {
        type, path = path ?? Source.Path, sha = sha ?? Source.Sha, encoding = "base64",
        size = size ?? Encoding.UTF8.GetByteCount(text), content = content ?? Convert.ToBase64String(Encoding.UTF8.GetBytes(text))
    });

    [Fact]
    public void KeepsOwnerAndVersionWithoutPublishingTheFile()
    {
        var item = QuickCreationGitHub.FromResponse(Source, Payload(), "me");
        Assert.Equal("me", item.UploaderId);
        Assert.Equal("doc", item.QuickCreationKind);
        Assert.Equal("map.md", item.FileName);
        Assert.Equal("项目简介", item.ExtractedText);
        Assert.Empty(item.Url);
        Assert.Null(item.StorageKey);
        Assert.Equal(Source, BsonSerializer.Deserialize<Attachment>(item.ToBson()).QuickCreationGitHub);
        Assert.Null(BsonSerializer.Deserialize<Attachment>(new BsonDocument()).QuickCreationGitHub);
        Assert.DoesNotContain(Source.Sha, JsonSerializer.Serialize(item));
        Assert.Equal("repos/owner/map/contents/a%20b/%23file.md?ref=work%2Fdocs",
            GitHubUserConnectionService.ContentsPath("owner", "map", "a b/#file.md", Source.Branch));
    }

    [Theory]
    [InlineData("README.md", true)]
    [InlineData("docs/Getting started.MARKDOWN", true)]
    [InlineData("教程/要点.txt", true)]
    [InlineData("file.html", false)]
    [InlineData("test.md/file", false)]
    [InlineData("../README.md", false)]
    [InlineData("/README.md", false)]
    [InlineData("a//b.txt", false)]
    [InlineData("a\\b.txt", false)]
    [InlineData("a\nfile.md", false)]
    public void ImportsOnlyRepositoryDocuments(string path, bool valid) =>
        Assert.Equal(valid, QuickCreationGitHub.ValidFile(Source with { Path = path }));

    [Fact]
    public void RequiresExactRepositoryRefAndVersion()
    {
        Assert.False(QuickCreationGitHub.ValidFile(Source with { Repo = ".." }));
        Assert.False(QuickCreationGitHub.ValidFile(Source with { Owner = "org/sub" }));
        Assert.False(QuickCreationGitHub.ValidFile(Source with { Branch = "" }));
        Assert.False(QuickCreationGitHub.ValidFile(Source with { Sha = "aaaaaaaa" }));
        Assert.Equal("GITHUB_DOCUMENT_CHANGED", Assert.Throws<GitHubException>(() =>
            QuickCreationGitHub.FromResponse(Source, Payload(sha: new string('b', 40)), "me")).Code);
        Assert.Equal(413, Assert.Throws<GitHubException>(() =>
            QuickCreationGitHub.FromResponse(Source, Payload(size: 1048577), "me")).HttpStatus);
        foreach (var value in new[] { Payload(path: "other.md"), Payload(type: "symlink"), Payload("  "),
            Payload(content: "?!"), Payload(content: "/w==", size: 1), Payload(size: 9), Payload("a\0b"),
            Payload("version https://git-lfs.github.com/spec/v1"), JsonSerializer.SerializeToElement(new { }) })
            Assert.Equal("GITHUB_DOCUMENT_INVALID", Assert.Throws<GitHubException>(() =>
                QuickCreationGitHub.FromResponse(Source, value, "me")).Code);
    }

    [Fact]
    public void DoesNotLogPrivateContentOrConflateQuotaWithPermissions()
    {
        var entry = Payload("private body");
        var evidence = JsonSerializer.Serialize(QuickCreationGitHub.Describe(entry, Source));
        Assert.DoesNotContain("README", evidence);
        Assert.DoesNotContain(entry.GetProperty("content").GetString()!, evidence);
        Assert.Contains("ok", evidence);
        using var denial = new HttpResponseMessage(HttpStatusCode.Forbidden);
        Assert.Equal(403, QuickCreationGitHub.Failure(denial).HttpStatus);
        using var limit = new HttpResponseMessage(HttpStatusCode.TooManyRequests);
        Assert.Equal(429, QuickCreationGitHub.Failure(limit).HttpStatus);
        denial.Headers.Add("X-RateLimit-Remaining", "0");
        Assert.Equal(429, QuickCreationGitHub.Failure(denial).HttpStatus);
    }
}
