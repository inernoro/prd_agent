using System.Text.Json;
using Microsoft.AspNetCore.Mvc;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Models.AgentUniverse;
using PrdAgent.Infrastructure.Services;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class ImageModelSelectorTests
{
    [Fact]
    public async Task ThreeImageEndpoints_ExposeOneChoicePerOffering_AndPassUnmodifiedProbe()
    {
        var original = Image("quartz-2089", isDefault: true, priority: 50);
        var migrated = Image("quartz-migration", platform: " PROVIDER-A ", model: " Q-2089 ",
            capabilities: ["image-gen"]);
        original.Aliases.Add("retired-public");
        original.LegacyPoolIds.Add("retired-pool");
        var alternative = Image("quartz-alternative", platform: "provider-b");
        var gateway = Gateway([migrated, alternative, original]);
        var query = new ModelPoolQueryService(gateway);
        var literary = new LiteraryAgentConfigController(null!, query, null!, null!);
        var toolbox = new AgentUniverseController([], query, null!, null!, gateway, null!, null!);

        var probe = await new ModelCatalogContractProbe(query, gateway).CheckAsync();
        Assert.Empty(probe.Failures);
        Assert.Equal(5, probe.TargetCount);
        Assert.Equal(8, probe.CatalogEntryCount);
        foreach (var response in new[] { await literary.GetText2ImgModels(default), await literary.GetImg2ImgModels(default) })
        {
            var options = Data<List<ModelPoolForAppResult>>(response);
            Assert.Equal([original.Code, alternative.Code], options.Select(x => x.Code));
            Assert.Equal(original.Id, Assert.Single(options, x => x.IsDefault).Id);
            Assert.Equal(original.Code, Assert.Single(options[0].Models).ModelId);
            foreach (var key in new[] { "retired-public", "pool_retired-pool" })
            {
                Assert.True(PreferenceModelSelection.TryNormalize(options, key, out var canonical));
                Assert.Equal("pool_" + original.Id, canonical);
            }
            // 展示目录支持回显，保存偏好走主干新增的权威目录，不能把已选身份改成当前默认。
            var authoritative = await query.GetAuthoritativeModelPoolsAsync(
                AppCallerRegistry.LiteraryAgent.Illustration.Text2Img, ModelTypes.ImageGen);
            foreach (var key in new[] { migrated.Code, "pool_" + migrated.Id })
            {
                Assert.True(PreferenceModelSelection.TryNormalize(options, key, out var shown));
                Assert.Equal("pool_" + original.Id, shown);
                Assert.True(PreferenceModelSelection.TryNormalize(authoritative, key, out var saved));
                Assert.Equal("pool_" + migrated.Id, saved);
            }
        }
        var data = Data<object>(await toolbox.AgentParameters("visual-agent", default));
        var parameters = JsonSerializer.SerializeToElement(data).GetProperty("parameters").Deserialize<List<AgentParameter>>();
        var model = Assert.Single(parameters!, x => x.Key == "model");
        Assert.Equal([original.Code, alternative.Code], model.Options.Select(x => x.Value));
        Assert.Equal(original.Code, model.Default);
        Assert.Equal(["retired-public"], original.Aliases);
        Assert.Equal(["retired-pool"], original.LegacyPoolIds);
    }

    [Fact]
    public async Task ExistingAliasesAndConflicts_AreNotReassignedToTheDefault()
    {
        var original = Image("first", isDefault: true);
        var migrated = Image("second");
        migrated.Aliases.Add("previous");
        migrated.LegacyPoolIds.Add("previous-id");
        // 两条不同物理线路公开了同名 ID。相同线路本来就会在展示时折叠。
        var gateway = Gateway([original, migrated,
            Image("third", model: "q-2090"), Image("THIRD", model: "q-2091")]);
        var query = new ModelPoolQueryService(gateway);
        var options = await query.GetAuthoritativeModelPoolsAsync(AppCallerRegistry.LiteraryAgent.Illustration.Img2Img, ModelTypes.ImageGen);

        Assert.True(PreferenceModelSelection.TryNormalize(options, "previous", out var canonical));
        Assert.Equal("pool_" + migrated.Id, canonical);
        Assert.True(PreferenceModelSelection.TryNormalize(options, "pool_previous-id", out var previous));
        Assert.Equal(canonical, previous);
        Assert.False(PreferenceModelSelection.TryNormalize(options, "third", out _));
        var check = await new ModelCatalogContractProbe(query, gateway).CheckAsync();
        Assert.Equal(3, check.Failures.Count(x => x.EndsWith(":DUPLICATE_PUBLIC_ID")));
        Assert.DoesNotContain(check.Failures, x => x.EndsWith(":DUPLICATE_PHYSICAL_OFFERING"));
    }

    [Fact]
    public async Task DuplicateDefaultsAndIdentityDrift_AreStillReported()
    {
        var first = Image("first", isDefault: true);
        var wrongMember = Image("second");
        wrongMember.Models.Clear();
        wrongMember.Models.Add(Image("first", model: "q-2090").Models[0]);
        var gateway = Gateway([first, Image("other-default", isDefault: true), wrongMember]);

        var check = await new ModelCatalogContractProbe(new ModelPoolQueryService(gateway), gateway).CheckAsync();
        Assert.Equal(3, check.Failures.Count(x => x.EndsWith(":DEFAULT_COUNT_2")));
        Assert.Equal(3, check.Failures.Count(x => x.EndsWith(":RUNTIME_DEFAULT_COUNT_2")));
        Assert.Equal(3, check.Failures.Count(x => x.EndsWith(":IDENTIFIER_DRIFT")));
    }

    [Fact]
    public async Task UnavailableDefaultAndHalfOpenRoute_StayVisibleAndKeepAlarm()
    {
        var gateway = Gateway([Image("ready"), Image("cooling", isDefault: true, health: "Unavailable", recovery: true)]);
        var query = new ModelPoolQueryService(gateway);
        var options = await query.GetModelPoolsAsync(AppCallerRegistry.LiteraryAgent.Illustration.Text2Img, ModelTypes.ImageGen);
        Assert.Equal(["cooling", "ready"], options.Select(x => x.Code));
        Assert.True(Assert.Single(options[0].Models).IsRecoveryProbeAvailable);
        var check = await new ModelCatalogContractProbe(query, gateway).CheckAsync();
        Assert.Equal(3, check.Failures.Count(x => x.EndsWith(":MODEL_UNAVAILABLE")));
        Assert.Equal(3, check.Failures.Count(x => x.EndsWith(":DUPLICATE_PHYSICAL_OFFERING")));
    }

    [Fact]
    public async Task DistinctRoutesAndUnknownIdentitiesStayVisible_EquivalentRoutesKeepTheirSavedIdentity()
    {
        var gateway = Gateway([
            Image("downranked", health: "Degraded"),
            Image("healthy", priority: 4),
            Image("text-only", platform: "provider-b", capabilities: [GatewayCapabilityContract.Text2Img]),
            Image("with-mask", model: "q-2091", imageCapabilities: new() { SupportsInpainting = true }),
            Image("unresolved-1", model: null),
            Image("unresolved-2", model: null),
            Image("unresolved-3", platform: " "),
            Image("unresolved-4", platform: " "),
            Image("next", model: "q-2090", isDefault: true),
        ]);
        var query = new ModelPoolQueryService(gateway);
        var options = await query.GetModelPoolsAsync(AppCallerRegistry.LiteraryAgent.Illustration.Text2Img, ModelTypes.ImageGen);
        Assert.Equal(["next", "text-only", "unresolved-1", "unresolved-2", "unresolved-3", "unresolved-4", "with-mask", "healthy"],
            options.Select(x => x.Code));
        Assert.Contains(GatewayCapabilityContract.Text2Img, options.Single(x => x.Code == "text-only").Capabilities);
        Assert.Contains("downranked", options.Single(x => x.Code == "healthy").Aliases);
        var catalog = await query.GetAuthoritativeModelPoolsAsync(
            AppCallerRegistry.LiteraryAgent.Illustration.Text2Img, ModelTypes.ImageGen);
        Assert.True(PreferenceModelSelection.TryNormalize(catalog, "downranked", out var saved));
        Assert.Equal("pool_id-downranked", saved);
        var check = await new ModelCatalogContractProbe(query, gateway).CheckAsync();
        Assert.Empty(check.Failures);
    }

    private static T Data<T>(IActionResult result) =>
        Assert.IsType<ApiResponse<T>>(Assert.IsType<OkObjectResult>(result).Value).Data!;

    // 只替换网关的只读目录。调用 Resolve、认领半开租约或发起模型请求都应让测试失败。
    private static ILlmGateway Gateway(List<AvailableModelPool> images)
    {
        var gateway = new Mock<ILlmGateway>(MockBehavior.Strict);
        gateway.Setup(x => x.GetAvailablePoolsAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync((string _, string type, CancellationToken _) =>
                type == ModelTypes.ImageGen ? images : [Image("other", isDefault: true)]);
        return gateway.Object;
    }

    private static AvailableModelPool Image(string code, bool isDefault = false, int priority = 1,
        string? platform = "provider-a", string? model = "q-2089", string health = "Healthy",
        bool recovery = false, List<string>? capabilities = null, GatewayImageCapabilitiesSnapshot? imageCapabilities = null) => new()
    {
        Id = "id-" + code,
        Code = code,
        Name = code,
        ResolutionType = "LogicalModel",
        Priority = priority,
        IsDefault = isDefault,
        Capabilities = capabilities ?? [GatewayCapabilityContract.ImageGeneration],
        Models = [new PoolModelInfo
        {
            PlatformId = "logical-model", ModelId = code,
            ActualPlatformId = platform, ActualModelId = model,
            HealthStatus = health, IsRecoveryProbeAvailable = recovery, ImageCapabilities = imageCapabilities,
        }],
    };
}
