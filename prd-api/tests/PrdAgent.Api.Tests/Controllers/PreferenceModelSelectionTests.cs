using PrdAgent.Api.Services;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using System.Security.Claims;
using Moq;
using PrdAgent.Core.Interfaces;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class PreferenceModelSelectionTests
{
    [Fact]
    public async Task StaleBrowserPreferenceIsRejectedBeforeAnyDatabaseWrite()
    {
        var catalog = new Mock<IModelPoolQueryService>();
        catalog.Setup(x => x.GetAuthoritativeModelPoolsAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync([Current()]);
        // 不可连接的本地地址证明拒绝发生在写库前；此测试不访问外部服务。
        var controller = new UserPreferencesController(new MongoDbContext("mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=100", "synthetic"), catalog.Object)
        { ControllerContext = new() { HttpContext = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "synthetic-user")], "test")) } } };
        var result = await controller.UpdateLiteraryAgentPreferences(new() { LiteraryAgentPreferences = new() { ImageModelId = "pool_deleted-id" } });
        var response = Assert.IsType<ApiResponse<object>>(Assert.IsType<BadRequestObjectResult>(result).Value);
        Assert.Equal("MODEL_REFERENCE_INVALID", response.Error?.Code);
    }

    [Theory]
    [InlineData("pool_logical-flare-fixed", "pool_logical-flare-fixed")]
    [InlineData("logical-flare-fixed", "pool_logical-flare-fixed")]
    [InlineData("gpt-image-2.6-flare", "pool_logical-flare-fixed")]
    [InlineData("pool_logical-image-quality", "pool_logical-image-quality")]
    [InlineData("image-quality", "pool_logical-image-quality")]
    public async Task NormalizeModelSelectionAsync_PreservesFixedModelIdentityEvenWhenDisplayCatalogFoldsDuplicateUpstream(
        string savedPreference,
        string expectedCanonical)
    {
        var gateway = new Mock<ILlmGateway>();
        gateway.Setup(x => x.GetAvailablePoolsAsync(It.IsAny<string>(), ModelTypes.ImageGen, It.IsAny<CancellationToken>()))
            .ReturnsAsync(
            [
                new AvailableModelPool
                {
                    Id = "logical-image-quality",
                    Name = "GPT 画师",
                    Code = "image-quality",
                    IdentityKind = "stable",
                    Priority = 10,
                    ResolutionType = "LogicalModel",
                    IsDefault = true,
                    IsDefaultForType = true,
                    Models =
                    [
                        new PoolModelInfo
                        {
                            ModelId = "image-quality",
                            PlatformId = "logical-model",
                            ActualPlatformId = "provider-openai",
                            ActualModelId = "gpt-image-2.6-flare",
                            HealthStatus = "Healthy",
                        },
                    ],
                },
                new AvailableModelPool
                {
                    Id = "logical-flare-fixed",
                    Name = "gpt-image-2.6-flare",
                    Code = "gpt-image-2.6-flare",
                    IdentityKind = "fixed",
                    Priority = 20,
                    ResolutionType = "LogicalModel",
                    Models =
                    [
                        new PoolModelInfo
                        {
                            ModelId = "gpt-image-2.6-flare",
                            PlatformId = "logical-model",
                            ActualPlatformId = "provider-openai",
                            ActualModelId = "gpt-image-2.6-flare",
                            HealthStatus = "Healthy",
                        },
                    ],
                },
            ]);

        var queryService = new ModelPoolQueryService(gateway.Object);

        // 展示目录将同物理线路的 fixed 模型折叠到 stable 代表项中，避免下拉菜单重复与契约探针告警
        var displayPools = await queryService.GetModelPoolsAsync(
            AppCallerRegistry.LiteraryAgent.Illustration.Text2Img,
            ModelTypes.ImageGen);
        var singleDisplayOption = Assert.Single(displayPools);
        Assert.Equal("image-quality", singleDisplayOption.Code);
        Assert.Contains("logical-flare-fixed", singleDisplayOption.LegacyPoolIds);

        // 偏好校验目录读取未折叠的权威目录，确保已保存的 fixed 选择继续保存为 pool_logical-flare-fixed，不被改写为 stable
        var controller = new UserPreferencesController(
            new MongoDbContext("mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=100", "synthetic"),
            queryService);
        var normalized = await controller.NormalizeModelSelectionAsync(
            savedPreference,
            ModelTypes.ImageGen,
            [
                AppCallerRegistry.LiteraryAgent.Illustration.Text2Img,
                AppCallerRegistry.LiteraryAgent.Illustration.Img2Img,
            ]);

        Assert.Null(normalized.Failure);
        Assert.Equal(expectedCanonical, normalized.Canonical);
    }

    private static ModelPoolForAppResult Current(string id = "stable")
        => new() { Id = id, Code = "image-quality", ResolutionType = "LogicalModel", Aliases = ["retired-public"], LegacyPoolIds = ["legacy-pool"] };

    [Theory]
    [InlineData("retired-public")]
    [InlineData("image-quality")]
    [InlineData("stable")]
    [InlineData("pool_stable")]
    [InlineData("pool_legacy-pool")]
    public void CurrentIdentityOrDeclaredInheritanceSavesCanonicalPoolId(string selected)
    {
        Assert.True(PreferenceModelSelection.TryNormalize([Current(), Current()], selected, out var canonical));
        Assert.Equal("pool_stable", canonical);
    }

    [Theory]
    [InlineData("pool_deleted-id")]
    [InlineData("unregistered-old-model")]
    public void StaleClientCannotReintroduceUnmappedDeletedIdentity(string selected)
        => Assert.False(PreferenceModelSelection.TryNormalize([Current()], selected, out _));

    [Fact]
    public void AmbiguousInheritanceDoesNotPickFirstAndEmptySelectionStillFollowsDefault()
    {
        Assert.False(PreferenceModelSelection.TryNormalize([Current(), Current("other")], "retired-public", out _));
        Assert.True(PreferenceModelSelection.TryNormalize([], null, out var canonical));
        Assert.Null(canonical);
    }
}
