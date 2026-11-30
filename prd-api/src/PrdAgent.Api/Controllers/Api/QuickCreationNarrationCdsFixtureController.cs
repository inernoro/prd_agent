using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Controllers.Api;

public sealed partial class DesignArtifactsController
{
    [HttpPost("/api/quick-creation/cds-narration-fixture")]
    [RequestSizeLimit(2 * 1024 * 1024)]
    public async Task<IActionResult> ImportQuickCreationNarrationFixture([FromBody] JsonElement source,
        [FromServices] IAssetStorage storage, [FromServices] IAdminPermissionService permissions, CancellationToken ct)
    {
        if (DeploymentScope.CurrentDurable != "prd-agent::codex/quick-creation-narration") return NotFound();
        var userId = this.GetRequiredUserId();
        var grants = await permissions.GetEffectivePermissionsAsync(userId, User.HasClaim("isRoot", "1"), ct);
        if (!grants.Contains(AdminPermissionCatalog.Super) && !grants.Contains(AdminPermissionCatalog.McpSpeechManage)) return Forbid();
        var original = Encoding.UTF8.GetBytes(source.GetRawText());
        if (Hash(original) != "ef352084e1a2e824b970ddacb35de85caca2cd54499405a0b37f23243555d906") return BadRequest();
        var json = QuickCreationBrowserPlayback.CompactJsonOptions;
        var metadata = new QuickCreationMedia
        {
            DurationSec = source.GetProperty("durationSec").GetDouble(), HasAudio = true, BundleBytes = original.Length,
            Captions = source.GetProperty("captions").Deserialize<List<QuickCreationCaption>>(json)!,
        };
        var id = Guid.NewGuid().ToString("N");
        var result = new DesignWorkspacePackage(DesignArtifactWorkspaceBroker.SchemaVersion, id, "fixture", new[]
        {
            Entry("film-bundle.json", original), Entry("film.json", JsonSerializer.SerializeToUtf8Bytes(metadata, json)),
        });
        var bytes = JsonSerializer.SerializeToUtf8Bytes(result, json);
        _ = DesignArtifactWorkspaceContract.ParseAndValidateResult(bytes, id, "fixture", 4 * 1024 * 1024, true, true);
        var stored = await storage.SaveAsync(bytes, "application/json", ct, "web-hosting", "meta", $"{id}.json", ".json");
        var run = new DesignArtifactRun
        {
            Id = id, UserId = userId, DeploymentSlug = DeploymentScope.Current, ArtifactType = DesignArtifactTypes.CodeFilm,
            Title = "配音验收 · 字幕新闻 29 秒原试看", Runtime = DesignArtifactRuntimes.OpenDesign, Status = RunStatuses.Done,
            Phase = "试看待确认", PhaseCode = DesignArtifactPhaseCodes.Completed, Progress = 100,
            WorkspaceBaseRevision = "fixture", WorkspaceResultAssetKey = stored.Key, WorkspaceResultSha256 = Hash(bytes),
            WorkspaceManifestSha256 = Hash(original), QuickCreationMedia = metadata, CompletedAt = DateTime.UtcNow,
            QuickCreation = new() { BrowserFilm = true, Trial = true, TemplateId = "caption-news", TargetDurationSec = 300, PlannedScenes = 15 },
        };
        await _db.DesignArtifactRuns.InsertOneAsync(run, cancellationToken: ct);
        return Ok(ApiResponse<object>.Ok(new { id }));

        static string Hash(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
        static DesignWorkspaceFile Entry(string name, byte[] bytes) => new(name, Convert.ToBase64String(bytes), Hash(bytes), bytes.Length, "application/json");
    }
}
