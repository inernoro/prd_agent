using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Api.Services;
using PrdAgent.Core.Security;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Infrastructure.Security;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

/// <summary>
/// 对外模型解析出来的结果必须带着物理模型上配的价格。
///
/// 为什么要一条行为用例：这条链路断掉之后**什么都不会红**。请求照常成功、模型照常回答，
/// 只是每一次调用都按「没配价」记账——币种判为过期、不进美元成本、不进预算，而日志里
/// 一个字都不会说（degradation-must-alarm：静默降级必须有闸）。
///
/// 它断过一次：价格写在 llmgw_models 的文档上（控制台价格抽屉弱类型写入），而读方的强类型
/// LLMModel 类当时没有这几个属性，读回来就是空。池退场之前这不成问题，因为价格挂在池成员上、
/// 解析走的是池成员那条路；改走对外模型线路之后，物理模型就成了价格的唯一载体。
///
/// 所以这里刻意走真 Mongo、真解析器，且价格用**弱类型**写进去——就是控制台那条写入路径的形态。
/// 强类型 seed 会绕开「读方字段对不对得上」这个问题，那样它测不到要测的东西。
/// </summary>
public sealed class LogicalOfferingPricingTests
{
    private const string Caller = "pricing-probe.chat::chat";
    private const string LogicalModelId = "pricing-probe-logical";
    private const string PlatformId = "pricing-probe-platform";
    private const string PhysicalModelId = "pricing-probe-model";
    private const string UpstreamModel = "gpt-4o";

    [Fact]
    public async Task 对外模型解析结果_必须带着物理模型上配的价格()
    {
        await WithRoutesAsync(async (resolver, _, _, observedAt) =>
        {
            var result = await resolver.ResolveAsync(Caller, ModelTypes.Chat);
            result.Success.ShouldBeTrue(result.ErrorMessage);
            result.ResolutionType.ShouldBe("LogicalModel");
            result.ActualModel.ShouldBe(UpstreamModel);

            result.InputPricePerMillion.ShouldBe(
                2.50m,
                "对外模型解析丢了输入单价——这条请求会被按「没配价」记账，而且不会有任何报错");
            result.OutputPricePerMillion.ShouldBe(10.00m);
            result.CachedInputPricePerMillion.ShouldBe(1.25m);
            result.CacheWritePricePerMillion.ShouldBe(3.125m);
            result.PricePerCall.ShouldBe(0.004m);
            result.PriceCurrency.ShouldBe(
                "USD",
                "币种丢了比单价丢了更隐蔽：记账侧会判成币种过期，把这笔调用整条排除在美元成本之外");
            result.PriceSource.ShouldBe("admin");
            result.PriceObservedAt.ShouldBe(observedAt);
            result.MaxTokens.ShouldBe(
                4096,
                customMessage: "对外模型解析丢了最大输出上限——模型页上填的那个值保存成功、界面回显正常，"
                               + "而走对外模型的流量一个都不受它约束");
        });
    }

    [Fact]
    public Task 独立预览目录与实际请求共用专线_不继承其他线路的健康状态()
        => WithRoutesAsync(async (resolver, db, config, _) =>
        {
            config["LlmGateway:OpenAIOnly"] = "true";
            config["LlmGateway:OpenAIChatPublicId"] = UpstreamModel;
            config["LlmGateway:OpenAIPlatformId"] = PlatformId;
            config["LlmGateway:OpenAIChatModelId"] = PhysicalModelId;
            await db.GetCollection<GatewayLogicalModel>("llmgw_logical_models").UpdateOneAsync(
                x => x.Id == LogicalModelId, Builders<GatewayLogicalModel>.Update
                    .Set(x => x.PublicId, UpstreamModel).Set(x => x.PublicIdNormalized, UpstreamModel));
            var platforms = db.GetCollection<LLMPlatform>("llmgw_platforms");
            (await resolver.GetAvailablePoolsAsync(Caller, ModelTypes.Chat)).Single().Models.Single()
                .HealthStatus.ShouldBe("Unavailable");
            (await resolver.ResolveAsync(Caller, ModelTypes.Chat)).Success.ShouldBeFalse();
            await db.GetCollection<GatewayModelOffering>("llmgw_model_offerings").UpdateOneAsync(
                x => x.LogicalModelId == LogicalModelId, Builders<GatewayModelOffering>.Update.Set(x => x.Enabled, false));
            await platforms.UpdateOneAsync(x => x.Id == PlatformId,
                Builders<LLMPlatform>.Update.Set(x => x.ApiUrl, "https://api.openai.com/v1"));
            var listed = (await resolver.GetAvailablePoolsAsync(Caller, ModelTypes.Chat)).Single().Models.Single();
            listed.HealthStatus.ShouldBe("Healthy");
            var route = await resolver.ResolveAsync(Caller, ModelTypes.Chat);
            route.Success.ShouldBeTrue(route.ErrorMessage);
            route.ActualModel.ShouldBe(UpstreamModel);
            route.ActualPlatformId.ShouldBe(listed.ActualPlatformId);
            (route.RetryCandidates?.Count ?? 0).ShouldBe(0);
        });

    [Theory]
    [InlineData(AppCallerRegistry.Admin.WebHosting.QuickCreationGenerate)]
    [InlineData(AppCallerRegistry.Admin.WebHosting.QuickCreationBrief)]
    public Task 快速创作同名模型只走绑定上游_故障和指定其他线路均不借用共享池(string caller)
        => WithRoutesAsync(async (resolver, db, config, _) =>
        {
            const string publicId = "gpt-6.3-astra";
            const string target = "dedicated-model";
            const string platform = "direct-openai";
            var logical = db.GetCollection<GatewayLogicalModel>("llmgw_logical_models");
            await logical.UpdateOneAsync(x => x.Id == LogicalModelId,
                Builders<GatewayLogicalModel>.Update.Set(x => x.PublicId, publicId)
                    .Set(x => x.PublicIdNormalized, publicId));
            (await resolver.ResolveAsync(caller, ModelTypes.Chat, publicId)).Success.ShouldBeFalse();
            (await resolver.GetAvailablePoolsAsync(caller, ModelTypes.Chat)).ShouldBeEmpty();

            await InsertAsync(db, "llmgw_platforms", new LLMPlatform
            {
                Id = platform, Name = "OpenAI", PlatformType = "openai", Enabled = true,
                ApiUrl = "https://direct.example.test/v1",
                ApiKeyEncrypted = ApiKeyCryptoKeyRing.Encrypt("sk-dedicated-fixture", config),
            });
            await InsertAsync(db, "llmgw_models", new LLMModel
            {
                Id = target, Name = publicId, ModelName = publicId, Protocol = "openai",
                PlatformId = platform, Enabled = true,
            });
            await InsertAsync(db, "llmgw_app_callers", new GatewayAppCallerRecord
            {
                AppCallerCode = caller, RequestType = ModelTypes.Chat, Status = "configured",
                DedicatedPublicId = publicId, DedicatedModelId = target, DedicatedPlatformId = platform,
            });

            var route = await resolver.ResolveAsync(caller, ModelTypes.Chat, publicId);
            route.Success.ShouldBeTrue(route.ErrorMessage);
            route.LogicalModelPublicId.ShouldBe(publicId);
            route.ActualModel.ShouldBe(publicId);
            route.ActualPlatformId.ShouldBe(platform);
            route.OfferingId.ShouldBeNull();
            (route.RetryCandidates?.Count ?? 0).ShouldBe(0);
            (await resolver.ResolveMetadataAsync(caller, ModelTypes.Chat, publicId)).ActualPlatformId.ShouldBe(platform);
            (await resolver.GetAvailablePoolsAsync(caller, ModelTypes.Chat)).Single().Code.ShouldBe(publicId);
            (await resolver.ResolveAsync(caller, ModelTypes.Chat, UpstreamModel)).Success.ShouldBeFalse();
            (await resolver.ResolveAsync(caller, ModelTypes.Chat, publicId, PlatformId, PhysicalModelId)).Success.ShouldBeFalse();
            (await resolver.ResolveAsync(Caller, ModelTypes.Chat, publicId)).ActualPlatformId.ShouldBe(PlatformId);

            await db.GetCollection<LLMModel>("llmgw_models").UpdateOneAsync(x => x.Id == target,
                Builders<LLMModel>.Update.Set(x => x.Enabled, false));
            (await resolver.ResolveAsync(caller, ModelTypes.Chat, publicId)).Success.ShouldBeFalse();
            (await resolver.GetAvailablePoolsAsync(caller, ModelTypes.Chat)).ShouldBeEmpty();
            (await resolver.ResolveAsync(Caller, ModelTypes.Chat)).ActualPlatformId.ShouldBe(PlatformId);
        });

    [Fact]
    public Task 已排队的快速创作只换原许可中的生成调用方_保留额度并隔离普通网页()
        => WithRoutesAsync(async (_, db, config, _) =>
        {
            const string ordinary = AppCallerRegistry.Admin.WebHosting.GenerateHtml;
            const string dedicated = AppCallerRegistry.Admin.WebHosting.QuickCreationGenerate;
            const string speech = AppCallerRegistry.McpSpeech.Synthesize;
            var permits = db.GetCollection<GatewayTaskPermitRecord>(GatewayTaskPermitRecord.CollectionName);
            var until = DateTime.UtcNow.AddHours(1);
            var permit = new GatewayTaskPermitRecord
            {
                TenantId = GatewayTenantDefaults.InternalTenantId, ActorUserId = "owner",
                SourceDeployment = TaskPermitDeployment.Resolve(config),
                SourceTask = "PrdAgent.Api.Controllers.Api.DesignArtifactsController.CreateQuickCreationRun",
                MaxCalls = 16, CallCount = 5, BoundRunIds = ["job"], ExpiresAt = until,
                AllowedAppCallerCodes = [ordinary, speech],
                Executions = [new() { RunId = "job", State = TaskExecutionLeaseStates.Running,
                    Fence = 4, OwnerHash = TaskExecutionCoordinator.OwnerHash("fixture"), LeaseUntil = until }],
            };
            await permits.InsertOneAsync(permit);
            var job = new DesignArtifactRun { Id = "job", TaskPermitId = permit.Id, UserId = "owner",
                Operation = DesignArtifactOperations.Generate };
            var lease = new TaskExecutionLeaseProof(permit.Id, "job", "fixture", 4);
            Task Apply(TaskExecutionLeaseProof proof) =>
                DesignArtifactGatewayGrantService.UpgradeQueuedCallerAsync(db, config, job, proof, default);
            Task<GatewayTaskPermitRecord> Read() => permits.Find(x => x.Id == permit.Id).FirstAsync();
            await Apply(lease);
            job.QuickCreation = new();
            await Apply(lease with { Fence = 3 });
            await Apply(lease with { RunId = "other" });
            (await Read()).AllowedAppCallerCodes.ShouldBe(new[] { ordinary, speech });
            await Apply(lease);
            await Apply(lease);
            var upgraded = await Read();
            upgraded.AllowedAppCallerCodes.ShouldBe(new[] { dedicated, speech });
            upgraded.MaxCalls.ShouldBe(16);
            upgraded.CallCount.ShouldBe(5);
            upgraded.ExpiresAt.ShouldBe(permit.ExpiresAt, TimeSpan.FromMilliseconds(1));
        });

    private static async Task WithRoutesAsync(Func<ModelResolver, IMongoDatabase, IConfiguration, DateTime, Task> check)
    {
        var connectionString = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
                               ?? "mongodb://127.0.0.1:27018";
        var settings = MongoClientSettings.FromConnectionString(connectionString);
        settings.ServerSelectionTimeout = TimeSpan.FromSeconds(3);
        var client = new MongoClient(settings);
        await client.GetDatabase("admin").RunCommandAsync<BsonDocument>(new BsonDocument("ping", 1));

        var gatewayDatabaseName = $"logical_pricing_{Guid.NewGuid():N}";
        var mapDatabaseName = $"logical_pricing_map_{Guid.NewGuid():N}";
        var gatewayData = new LlmGatewayDataContext(connectionString, gatewayDatabaseName);
        var mapData = new MongoDbContext(connectionString, mapDatabaseName);
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["LlmGateway:InternalTenantId"] = GatewayTenantDefaults.InternalTenantId,
                ["ApiKeyCrypto:Secret"] = "logical-pricing-test-secret-2026",
            })
            .Build();

        var observedAt = new DateTime(2026, 9, 16, 8, 0, 0, DateTimeKind.Utc);
        try
        {
            await SeedAsync(gatewayData.Database, configuration, observedAt);
            var resolver = new ModelResolver(
                mapData, configuration, NullLogger<ModelResolver>.Instance, gatewayData);

            await check(resolver, gatewayData.Database, configuration, observedAt);
        }
        finally
        {
            await client.DropDatabaseAsync(gatewayDatabaseName);
            await client.DropDatabaseAsync(mapDatabaseName);
        }
    }

    private static async Task SeedAsync(
        IMongoDatabase database, IConfiguration configuration, DateTime observedAt)
    {
        await database.GetCollection<GatewayAppCallerRecord>("llmgw_app_callers")
            .InsertOneAsync(new GatewayAppCallerRecord
            {
                TenantId = GatewayTenantDefaults.InternalTenantId,
                AppCallerCode = Caller,
                RequestType = ModelTypes.Chat,
                Status = "configured",
            });

        await InsertAsync(database, "llmgw_platforms", new LLMPlatform
        {
            Id = PlatformId,
            Name = "计价用例平台",
            PlatformType = "openai",
            ApiUrl = "https://pricing-probe.example.test/v1",
            ApiKeyEncrypted = ApiKeyCryptoKeyRing.Encrypt("sk-pricing-probe", configuration),
            Enabled = true,
        });

        // 价格用**弱类型**写，与控制台价格抽屉那条写入路径同形。
        // 换成强类型 seed 就绕开了「读方字段对不对得上」，用例会变成一条测不到东西的绿灯。
        var modelDocument = new LLMModel
        {
            Id = PhysicalModelId,
            Name = UpstreamModel,
            ModelName = UpstreamModel,
            PlatformId = PlatformId,
            Protocol = "openai",
            Enabled = true,
        }.ToBsonDocument();
        modelDocument["TenantId"] = GatewayTenantDefaults.InternalTenantId;
        modelDocument["InputPricePerMillion"] = 2.50m;
        modelDocument["OutputPricePerMillion"] = 10.00m;
        modelDocument["CachedInputPricePerMillion"] = 1.25m;
        modelDocument["CacheWritePricePerMillion"] = 3.125m;
        modelDocument["PricePerCall"] = 0.004m;
        modelDocument["PriceCurrency"] = "USD";
        modelDocument["PriceSource"] = "admin";
        modelDocument["PriceObservedAt"] = observedAt;
        // 最大输出上限与价格走同一条路（都只存在物理模型文档上），所以放同一个用例里断言。
        modelDocument["MaxTokens"] = 4096;
        await database.GetCollection<BsonDocument>("llmgw_models").InsertOneAsync(modelDocument);

        await InsertAsync(database, "llmgw_logical_models", new GatewayLogicalModel
        {
            Id = LogicalModelId,
            PublicId = "pricing-probe",
            PublicIdNormalized = "pricing-probe",
            Name = "计价用例模型",
            ModelType = ModelTypes.Chat,
            Capabilities = ["chat"],
            IsDefaultForType = true,
            Enabled = true,
        });
        await InsertAsync(database, "llmgw_model_offerings", new GatewayModelOffering
        {
            Id = "pricing-probe-offering",
            LogicalModelId = LogicalModelId,
            TargetId = PhysicalModelId,
            TargetKind = "model",
            UpstreamModelId = UpstreamModel,
            Protocol = "openai",
            Enabled = true,
            Priority = 10,
            HealthStatus = ModelHealthStatus.Healthy,
        });
    }

    private static async Task InsertAsync<T>(IMongoDatabase database, string collectionName, T value)
    {
        var document = value!.ToBsonDocument();
        document["TenantId"] = GatewayTenantDefaults.InternalTenantId;
        await database.GetCollection<BsonDocument>(collectionName).InsertOneAsync(document);
    }
}
