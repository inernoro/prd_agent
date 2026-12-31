using MongoDB.Bson;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Lifecycle;
using PrdAgent.LlmGw.ModelAdvisories;
using Xunit;

namespace PrdAgent.Tests;

public sealed class GatewayLifecycleAndPinnedSyncTests
{
    [Theory]
    [InlineData("logical_model", LlmGwPermissions.ConfigWrite)]
    [InlineData("offering", LlmGwPermissions.ConfigWrite)]
    [InlineData("model", LlmGwPermissions.ConfigWrite)]
    [InlineData("platform", LlmGwPermissions.ConfigWrite)]
    [InlineData("exchange", LlmGwPermissions.ConfigWrite)]
    [InlineData("service_key", LlmGwPermissions.ServiceKeyWrite)]
    [InlineData("team", LlmGwPermissions.OrganizationWrite)]
    public void RequiredPermissionFor_覆盖全部7类实体并严格映射到对应授权(string entityType, string expectedPermission)
    {
        Assert.Contains(entityType, OneClickUnbindDeletePolicy.SupportedEntityTypes);
        Assert.Equal(expectedPermission, OneClickUnbindDeletePolicy.RequiredPermissionFor(entityType));
    }

    [Fact]
    public void FinalizePreview_无阻断可直接删_可解绑支持一键解绑_在途任务硬阻断()
    {
        var clean = OneClickUnbindDeletePolicy.FinalizePreview("model", "m1", "GPT", "gpt-4o", "chat", []);
        Assert.True(clean.CanDirectDelete);
        Assert.False(clean.CanOneClickUnbind);
        Assert.False(clean.HardBlocked);

        var detachable = OneClickUnbindDeletePolicy.FinalizePreview("logical_model", "l1", "Default", "default-chat", "chat",
        [
            new DeletePreviewBlockerDto { Code = "IS_DEFAULT_FOR_TYPE", AutoDetachable = true, RequiresReplacement = true, HardBlocked = false },
            new DeletePreviewBlockerDto { Code = "CHILD_OFFERINGS", AutoDetachable = true, HardBlocked = false },
        ]);
        Assert.False(detachable.CanDirectDelete);
        Assert.True(detachable.CanOneClickUnbind);
        Assert.False(detachable.HardBlocked);

        var hardBlocked = OneClickUnbindDeletePolicy.FinalizePreview("offering", "o1", "Route", "r1", "video_generation",
        [
            new DeletePreviewBlockerDto { Code = "OFFERING_ENABLED", AutoDetachable = true, HardBlocked = false },
            new DeletePreviewBlockerDto { Code = "OFFERING_INFLIGHT_JOBS", AutoDetachable = false, HardBlocked = true },
        ]);
        Assert.False(hardBlocked.CanDirectDelete);
        Assert.False(hardBlocked.CanOneClickUnbind);
        Assert.True(hardBlocked.HardBlocked);
    }

    [Fact]
    public void PoolMemberMatchesModel_与_PoolReferencesExchange_覆盖直指与别名引用()
    {
        var model = new BsonDocument
        {
            { "_id", "m-1" },
            { "PlatformId", "p-1" },
            { "ModelName", "gpt-5.2" },
            { "Name", "GPT 5.2" },
        };
        Assert.True(OneClickUnbindDeletePolicy.PoolMemberMatchesModel(
            new BsonDocument { { "PlatformId", "p-1" }, { "ModelId", "gpt-5.2" } }, model));
        Assert.True(OneClickUnbindDeletePolicy.PoolMemberMatchesModel(
            new BsonDocument { { "PlatformId", "p-1" }, { "ModelId", "m-1" } }, model));
        Assert.False(OneClickUnbindDeletePolicy.PoolMemberMatchesModel(
            new BsonDocument { { "PlatformId", "p-2" }, { "ModelId", "gpt-5.2" } }, model));

        var exchange = new BsonDocument
        {
            { "_id", "ex-1" },
            { "ModelAliases", new BsonArray { "fal-flux-pro" } },
        };
        var poolById = new BsonDocument
        {
            { "Models", new BsonArray { new BsonDocument { { "PlatformId", "ex-1" }, { "ModelId", "any" } } } },
        };
        var poolByAlias = new BsonDocument
        {
            { "Models", new BsonArray { new BsonDocument { { "PlatformId", "__exchange__" }, { "ModelId", "fal-flux-pro" } } } },
        };
        var poolUnrelated = new BsonDocument
        {
            { "Models", new BsonArray { new BsonDocument { { "PlatformId", "__exchange__" }, { "ModelId", "other-model" } } } },
        };
        Assert.True(OneClickUnbindDeletePolicy.PoolReferencesExchange(poolById, exchange));
        Assert.True(OneClickUnbindDeletePolicy.PoolReferencesExchange(poolByAlias, exchange));
        Assert.False(OneClickUnbindDeletePolicy.PoolReferencesExchange(poolUnrelated, exchange));
    }

    [Theory]
    [InlineData("gpt-5.4", true)]
    [InlineData("gpt-6.3-astra", true)]
    [InlineData("openai/gpt-5-mini", true)]
    [InlineData("claude-sonnet-4-20250514", true)]
    [InlineData("claude-opus-4.1", true)]
    [InlineData("gemini-2.5-pro", true)]
    [InlineData("gemini-3-flash-preview", true)]
    [InlineData("deepseek-r1", true)]
    [InlineData("deepseek-v3-0324", true)]
    [InlineData("doubao-seed-2.0-pro", true)]
    [InlineData("qwen3-235b-a22b", true)]
    [InlineData("grok-4", true)]
    [InlineData("kimi-k2-0711-preview", true)]
    [InlineData("gpt-3.5-turbo", false)]
    [InlineData("text-embedding-ada-002", false)]
    public void IsLatestFlagshipModel_精准识别最新旗舰与排除旧型号(string modelId, bool expected)
    {
        Assert.Equal(expected, PinnedModelCatalogRules.IsLatestFlagshipModel(modelId));
    }

    [Fact]
    public void PinnedModelCatalogRules_生成规范PublicId并正确推断用途与排序()
    {
        Assert.Equal("openai-gpt-5.4", PinnedModelCatalogRules.BuildSlugPublicId("openai/gpt-5.4"));
        Assert.Equal("doubao-seed-2.0-pro", PinnedModelCatalogRules.BuildSlugPublicId("Doubao-Seed-2.0-Pro"));
        Assert.Equal("image_generation", PinnedModelCatalogRules.InferModelType("gpt-image-2.5", ["image_generation"]));
        Assert.Equal("video_generation", PinnedModelCatalogRules.InferModelType("seedance-1-5-pro", []));
        Assert.Equal("chat", PinnedModelCatalogRules.InferModelType("gpt-5.4", []));

        var (flagshipRank, flagshipReason) = PinnedModelCatalogRules.ComputeRecommendation(
            "gpt-6.3-astra", DateTimeOffset.UtcNow.ToUnixTimeSeconds(), hasPricing: true, isFlagship: true);
        var (regularRank, _) = PinnedModelCatalogRules.ComputeRecommendation(
            "legacy-custom-chat", null, hasPricing: false, isFlagship: false);
        Assert.True(flagshipRank < regularRank);
        Assert.Contains("旗舰", flagshipReason);
    }

    [Fact]
    public void NormalizeCleanupScope_非法值安全回退为all()
    {
        Assert.Equal("offerings", OneClickUnbindDeletePolicy.NormalizeCleanupScope("offerings"));
        Assert.Equal("models", OneClickUnbindDeletePolicy.NormalizeCleanupScope("MODELS"));
        Assert.Equal("all", OneClickUnbindDeletePolicy.NormalizeCleanupScope("invalid"));
        Assert.Equal("all", OneClickUnbindDeletePolicy.NormalizeCleanupScope(null));
    }
}
