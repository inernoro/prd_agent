using System.Text.Json;
using Microsoft.Extensions.Configuration;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.InfraAgentSessions;
using Xunit;
using Service = PrdAgent.Infrastructure.Services.InfraAgentSessions.InfraAgentSessionService;

namespace PrdAgent.Api.Tests.Services;

public class InfraAgentNativeProjectTests
{
    [Fact]
    public void ReadingAnInterruptedDraftNeverEnablesAnActiveOrUnpairedSession()
    {
        var s = new InfraAgentSession
        {
            Status = InfraAgentSessionStatuses.Failed, ClientApp = "map-cloud-app",
            ConnectionId = "project-map", CdsSessionId = "cds-agent-test"
        };
        Assert.True(Service.CanReadFailedProject(s));
        s.ActiveMessageId = "busy";
        Assert.False(Service.CanReadFailedProject(s));
        s.ActiveMessageId = null;
        s.CleanupRequestedAt = DateTime.UtcNow;
        Assert.False(Service.CanReadFailedProject(s));
        s.CleanupRequestedAt = null;
        s.ProjectRecovery = new();
        Assert.False(Service.CanReadFailedProject(s));
        s.ProjectRecovery = null;
        s.ConnectionId = "shared";
        Assert.False(Service.CanReadFailedProject(s));
        Assert.False(Service.CanApproveExecution("failed"));
        Assert.False(Service.CanApproveExecution("running"));
        Assert.False(Service.CanApproveExecution("unexpected"));
        Assert.True(Service.CanApproveExecution("completed"));
        Assert.True(Service.CanApproveExecution(null)); // 旧工作卷没有原生执行记录
    }

    [Fact]
    public void ExistingProjectChoosesOnlyItsOwnConfiguredTools()
    {
        var cfg = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["alpha:CodexModel"] = "gpt-6.3-astra",
            ["alpha:ClaudeModel"] = "map-claude-sonnet-4.6",
            ["beta:ClaudeModel"] = "bad\nvalue"
        }).Build();
        Assert.Equal(new[] { "codex", "claude" }, Service.ConfiguredExecutors(cfg, "alpha:"));
        Assert.Empty(Service.ConfiguredExecutors(cfg, "beta:"));
        Assert.Empty(Service.ConfiguredExecutors(cfg, "missing:"));
    }

    [Fact]
    public void ExecutionConfirmationBindsUserMessageAndSelectedModel()
    {
        var proof = JsonSerializer.SerializeToElement(new { executor = "codex", model = "gpt-x",
            executionId = Guid.NewGuid().ToString("N"), messageHash = new string('a', 64) });
        Assert.True(Service.MatchesPreparation(proof, "codex", "gpt-x", new string('a', 64)));
        Assert.False(Service.MatchesPreparation(proof, "claude", "gpt-x", new string('a', 64)));
        Assert.False(Service.MatchesPreparation(proof, "codex", "gpt-y", new string('a', 64)));
        Assert.False(Service.MatchesPreparation(proof, "codex", "gpt-x", new string('b', 64)));
        Assert.False(Service.MatchesPreparation(JsonSerializer.SerializeToElement(new { bound = true }), "codex", "gpt-x", "x"));
    }

    [Fact]
    public void OnlyOneUnambiguousPublicPageMayOverrideThePreviewRoot()
    {
        var root = new Uri("https://preview.example.org");
        const string file = "prd-admin/public/trips/riverside.html";
        Assert.Equal("https://preview.example.org/trips/riverside.html", Service.ProjectPreview(root,
            Service.ProjectPagePath([file, "prd-admin/src/app.ts"])));
        Assert.Null(Service.ProjectPagePath([file, "prd-admin/public/other.html"]));
        Assert.Null(Service.ProjectPagePath(["private/page.html"]));
        foreach (var path in new[] { "//foreign.host/page.html", "/other.html", "../up.html",
            "trips/../file.html", "x.html?x", "a\\file.html", "https://foreign.host/page.html", "a%2f.html" })
            Assert.Equal(root.AbsoluteUri, Service.ProjectPreview(root, path));
    }
}
