using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Infrastructure.Security;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

/// <summary>
/// 名录门的**行为**用例（真 Mongo、真解析器，不是扫源码）。
///
/// 为什么非要行为用例：白名单能不能拦住，线上反而验不出来——控制台的每一条写入路径
/// 现在都会盖放行标记，所以正常操作根本造不出「名录外且没有标记」的那种行。
/// 真造得出它的只有这道门要防的那件事本身：绕过控制台直接往库里写一条模型文档。
/// 这里就是把那件事做出来，然后看解析器认不认。
///
/// 三个断言互为对照，缺一条就说明不了问题：
///   名录内的  → 放行（证明门没有见谁都拦）
///   名录外无标记 → 拦下，且给的是专属错误码（证明门真的拦，且拦得能被定位）
///   同一条补上标记 → 放行（证明拦的依据是标记，不是「名字长得不对」）
/// </summary>
[Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
public sealed class ModelCatalogGateBehaviorTests
{
    private const string Caller = "catalog-gate-test.chat::chat";
    private const string PoolId = "catalog-gate-pool";
    private const string LogicalModelId = "catalog-gate-logical";
    /// <summary>两条物理模型文档的 _id，线路按 id 指向它们（与 SeedAsync 里的命名同一套）。</summary>
    private const string CatalogModelId = "catalog-gate-gpt-4o";
    private const string OutsideModelId = "catalog-gate-some-vendor-experimental-model-x";
    private const string PlatformId = "catalog-gate-platform";
    /// <summary>名录内：内置名录第一条就是它，走「查名录」那一支放行。</summary>
    private const string CatalogModel = "gpt-4o";
    /// <summary>名录外：真实存在的模型，但不在我们登记的那 38 条里。</summary>
    private const string OutsideModel = "some-vendor/experimental-model-x";
    /// <summary>旧形态兑换所：别名只在 ModelAlias 里，没有 Models 数组，也就没有地方盖逐条标记。</summary>
    private const string LegacyExchangeId = "gw-exchange-catalog-gate-legacy";
    /// <summary>旧形态兑换所挂在自己的对外模型下，由自己的调用方认领——否则它会顶替被测线路。</summary>
    private const string LegacyCaller = "catalog-gate-legacy.chat::chat";
    private const string LegacyLogicalModelId = "catalog-gate-logical-legacy";
    private const string LegacyAlias = "some-vendor/legacy-exchange-model";

    [Fact]
    public async Task 名录外且没有放行标记的模型_必须被拦下并点名错误码()
    {
        var connectionString = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
                               ?? "mongodb://127.0.0.1:27018";
        var settings = MongoClientSettings.FromConnectionString(connectionString);
        settings.ServerSelectionTimeout = TimeSpan.FromSeconds(3);
        var client = new MongoClient(settings);
        await client.GetDatabase("admin").RunCommandAsync<BsonDocument>(new BsonDocument("ping", 1));

        var gatewayDatabaseName = $"catalog_gate_{Guid.NewGuid():N}";
        var mapDatabaseName = $"catalog_gate_map_{Guid.NewGuid():N}";
        var gatewayData = new LlmGatewayDataContext(connectionString, gatewayDatabaseName);
        var mapData = new MongoDbContext(connectionString, mapDatabaseName);
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["LlmGateway:InternalTenantId"] = GatewayTenantDefaults.InternalTenantId,
                ["ApiKeyCrypto:Secret"] = "catalog-gate-test-secret-2026",
            })
            .Build();

        try
        {
            await SeedAsync(gatewayData.Database, configuration);
            var resolver = new ModelResolver(
                mapData, configuration, NullLogger<ModelResolver>.Instance, gatewayData);

            // 一、名录内的模型照常放行。没有这一条，下面的「拦下」可能只是因为整条链路本来就不通。
            var allowed = await resolver.ResolveAsync(
                Caller, ModelTypes.Chat,
                expectedModel: CatalogModel, pinnedPlatformId: PlatformId, pinnedModelId: CatalogModel);
            allowed.Success.ShouldBeTrue(allowed.ErrorMessage);
            allowed.ActualModel.ShouldBe(CatalogModel);

            // 二、名录外、库里那条没有放行标记（= 有人绕过控制台直接写进来的形态）→ 必须拦。
            var blocked = await resolver.ResolveAsync(
                Caller, ModelTypes.Chat,
                expectedModel: OutsideModel, pinnedPlatformId: PlatformId, pinnedModelId: OutsideModel);
            blocked.Success.ShouldBeFalse("名录外又没被放行过的模型不该被解析出来");
            blocked.FailureCode.ShouldBe(
                GatewayRouteFailure.ModelNotInCatalog,
                "拦下来还不够，要给专属错误码——否则管理员看到的又是一句「服务不可用」，分不清是没成员还是这个成员不该用");

            // 三、给同一条补上放行标记（= 管理员在控制台显式放行 / 名录门上线时的存量迁移）→ 放行。
            // 这一条把「拦的依据是标记」钉死：不补标记它就一直是拦着的，补了立刻能用。
            await gatewayData.Database.GetCollection<BsonDocument>("llmgw_models").UpdateOneAsync(
                Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", GatewayTenantDefaults.InternalTenantId),
                    Builders<BsonDocument>.Filter.Eq("ModelName", OutsideModel),
                    // 必须带 PlatformId：库里还有一批同名的诱饵文档（见 SeedAsync），
                    // 只按名字改会改到诱饵头上，这一步就证明不了「拦的依据是标记」。
                    Builders<BsonDocument>.Filter.Eq("PlatformId", PlatformId)),
                Builders<BsonDocument>.Update.Set("AllowedOutsideCatalog", true));

            var afterAllowlisting = await resolver.ResolveAsync(
                Caller, ModelTypes.Chat,
                expectedModel: OutsideModel, pinnedPlatformId: PlatformId, pinnedModelId: OutsideModel);
            afterAllowlisting.Success.ShouldBeTrue(afterAllowlisting.ErrorMessage);
            afterAllowlisting.ActualModel.ShouldBe(OutsideModel);
        }
        finally
        {
            await client.DropDatabaseAsync(gatewayDatabaseName);
            await client.DropDatabaseAsync(mapDatabaseName);
        }
    }

    /// <summary>
    /// 主选被拦下，但重试链里还有过得了门的成员时，必须顶上来，不能整条请求失败。
    ///
    /// 池里混进一个名录外未放行的成员（绕过控制台直接写库就会这样），若因此让整条链一起失败，
    /// 就是把「一个成员的问题」放大成「这条 appCaller 的功能不可用」——
    /// `llm-gateway.md` 规则 4 明令禁止：单成员失败只更新该成员健康，不得关停整条功能。
    ///
    /// 两个方向都断言：过门的成员顶上来（可用性），而它顶上来之后**自己**必须是过门的那个
    /// （不是随便抓一个来充数）；池里一个都过不了时仍然报 MODEL_NOT_IN_CATALOG。
    /// </summary>
    [Fact]
    public async Task 主选被拦下但重试链里有过门成员时_必须顶上来()
    {
        var connectionString = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
                               ?? "mongodb://127.0.0.1:27018";
        var settings = MongoClientSettings.FromConnectionString(connectionString);
        settings.ServerSelectionTimeout = TimeSpan.FromSeconds(3);
        var client = new MongoClient(settings);
        await client.GetDatabase("admin").RunCommandAsync<BsonDocument>(new BsonDocument("ping", 1));

        var gatewayDatabaseName = $"catalog_gate_promote_{Guid.NewGuid():N}";
        var mapDatabaseName = $"catalog_gate_promote_map_{Guid.NewGuid():N}";
        var gatewayData = new LlmGatewayDataContext(connectionString, gatewayDatabaseName);
        var mapData = new MongoDbContext(connectionString, mapDatabaseName);
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["LlmGateway:InternalTenantId"] = GatewayTenantDefaults.InternalTenantId,
                ["ApiKeyCrypto:Secret"] = "catalog-gate-test-secret-2026",
            })
            .Build();

        try
        {
            // 两条线路：顺位在前的那条是名录外未放行（要被拦），在后的那条在名录内（该顶上来）。
            // Seed 默认把名录内那条排在前面，这里把顺位对调，让被拦的成为主选。
            await SeedAsync(gatewayData.Database, configuration);
            var offerings = gatewayData.Database.GetCollection<BsonDocument>("llmgw_model_offerings");
            await offerings.UpdateOneAsync(
                Builders<BsonDocument>.Filter.Eq("_id", "catalog-gate-offering-out"),
                Builders<BsonDocument>.Update.Set("Priority", 10));
            await offerings.UpdateOneAsync(
                Builders<BsonDocument>.Filter.Eq("_id", "catalog-gate-offering-in"),
                Builders<BsonDocument>.Update.Set("Priority", 20));

            var resolver = new ModelResolver(
                mapData, configuration, NullLogger<ModelResolver>.Instance, gatewayData);
            // 不点名：走对外模型的顺位，主选是排在最前的那条（名录外未放行）。
            var routed = await resolver.ResolveAsync(Caller, ModelTypes.Chat);

            routed.FailureCode.ShouldNotBe(
                GatewayRouteFailure.ModelNotInCatalog,
                "这条模型下还有过门的线路，却让整条请求失败——一个成员的问题被放大成整条 appCaller 不可用");
            routed.Success.ShouldBeTrue(routed.ErrorMessage);
            routed.ActualModel.ShouldBe(
                CatalogModel,
                "顶上来的必须是过门的那条线路，不能把被拦下的那个原样放出去");
        }
        finally
        {
            await client.DropDatabaseAsync(gatewayDatabaseName);
            await client.DropDatabaseAsync(mapDatabaseName);
        }
    }

    /// <summary>
    /// 控制台的补标记还没跑完时，这道门只许记录、不许拦。
    ///
    /// 控制台与 serving 是两个容器，compose 里都只依赖 Mongo，serving 的就绪探针也只看自己活没活——
    /// 「控制台还没起来 / 迁移失败了」与「数据面已经在按 enforce 拦」完全可能同时成立。
    /// 一旦成立，名录门上线前入库的存量模型会集体收到 MODEL_NOT_IN_CATALOG：
    /// 一次控制面故障就这样扩大成了整片数据面故障，而 `llm-gateway.md` 规则 7 明令禁止。
    ///
    /// 所以判据不是配置怎么写，而是补标记这件事做完没有。这条用例造的正是那个窗口：
    /// 同一批数据、同一个 enforce 配置，只差 llmgw_migrations 里的完成标记——
    /// 没有标记必须放行，补上标记立刻开始拦。两个方向都断言，少一个方向就说明不了判据是它。
    /// </summary>
    [Fact]
    public async Task 补标记迁移没跑完时_名录门只记录不拦()
    {
        var connectionString = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
                               ?? "mongodb://127.0.0.1:27018";
        var settings = MongoClientSettings.FromConnectionString(connectionString);
        settings.ServerSelectionTimeout = TimeSpan.FromSeconds(3);
        var client = new MongoClient(settings);
        await client.GetDatabase("admin").RunCommandAsync<BsonDocument>(new BsonDocument("ping", 1));

        var gatewayDatabaseName = $"catalog_gate_premigration_{Guid.NewGuid():N}";
        var mapDatabaseName = $"catalog_gate_premigration_map_{Guid.NewGuid():N}";
        var gatewayData = new LlmGatewayDataContext(connectionString, gatewayDatabaseName);
        var mapData = new MongoDbContext(connectionString, mapDatabaseName);
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["LlmGateway:InternalTenantId"] = GatewayTenantDefaults.InternalTenantId,
                ["ApiKeyCrypto:Secret"] = "catalog-gate-test-secret-2026",
                // 配置写的是 enforce（默认值就是它）——这条用例要证明「光有意愿还不够」。
                ["LlmGateway:ModelCatalogGate"] = "enforce",
                // 不缓存「还没跑完」这个结论：这条用例要在同一个进程里看它从放行翻成拦截，
                // 隔着 30 秒默认节流就看不到那次翻转（而线上要的正是那点节流）。
                ["LlmGateway:ModelCatalogGateRecheckSeconds"] = "0",
            })
            .Build();

        try
        {
            await SeedAsync(gatewayData.Database, configuration);
            // 把完成标记撤掉，回到「控制台还没迁完」的那一刻。数据本身一个字节都不动。
            await gatewayData.Database.DropCollectionAsync(GatewayCatalogMigrations.CollectionName);

            var resolver = new ModelResolver(
                mapData, configuration, NullLogger<ModelResolver>.Instance, gatewayData);
            var duringMigration = await resolver.ResolveAsync(
                Caller, ModelTypes.Chat,
                expectedModel: OutsideModel, pinnedPlatformId: PlatformId, pinnedModelId: OutsideModel);
            duringMigration.FailureCode.ShouldNotBe(
                GatewayRouteFailure.ModelNotInCatalog,
                "补标记还没跑完就开拦，等于把控制面故障扩大成数据面故障——存量模型会集体被误伤");
            duringMigration.Success.ShouldBeTrue(duringMigration.ErrorMessage);

            // 补上完成标记 → 同一条请求立刻被拦。判据确实是标记，不是别的什么东西。
            await MarkCatalogMigrationsCompleteAsync(gatewayData.Database);
            var afterMigration = await resolver.ResolveAsync(
                Caller, ModelTypes.Chat,
                expectedModel: OutsideModel, pinnedPlatformId: PlatformId, pinnedModelId: OutsideModel);
            afterMigration.FailureCode.ShouldBe(
                GatewayRouteFailure.ModelNotInCatalog,
                "补标记跑完之后这道门必须真拦，否则它等于没上线");
        }
        finally
        {
            await client.DropDatabaseAsync(gatewayDatabaseName);
            await client.DropDatabaseAsync(mapDatabaseName);
        }
    }

    /// <summary>
    /// 兑换所来的模型：门判的是**这一条别名**有没有被放行，不是「它来自兑换所」。
    ///
    /// 认容器不认条目的写法看不出毛病——兑换所确实是管理员建的，里面的别名也确实是他列的。
    /// 但那是「进了这个门的都算放行」：往兑换所的 Models 数组里加一个从没被人看过的别名，
    /// 名录门照样放它出去，而这正是它要拦的形态，只是换了个集合。
    ///
    /// 这里造的就是那件事：兑换所声明了一条名录外别名、但没有 per-model 放行标记。
    /// 补上标记之后必须不再被这道门拦——「拦的依据是标记」由此钉死。
    /// </summary>
    [Fact]
    public async Task 兑换所里没盖放行标记的别名_必须被拦下()
    {
        var connectionString = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
                               ?? "mongodb://127.0.0.1:27018";
        var settings = MongoClientSettings.FromConnectionString(connectionString);
        settings.ServerSelectionTimeout = TimeSpan.FromSeconds(3);
        var client = new MongoClient(settings);
        await client.GetDatabase("admin").RunCommandAsync<BsonDocument>(new BsonDocument("ping", 1));

        var gatewayDatabaseName = $"catalog_gate_exchange_{Guid.NewGuid():N}";
        var mapDatabaseName = $"catalog_gate_exchange_map_{Guid.NewGuid():N}";
        var gatewayData = new LlmGatewayDataContext(connectionString, gatewayDatabaseName);
        var mapData = new MongoDbContext(connectionString, mapDatabaseName);
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["LlmGateway:InternalTenantId"] = GatewayTenantDefaults.InternalTenantId,
                ["ApiKeyCrypto:Secret"] = "catalog-gate-test-secret-2026",
            })
            .Build();

        const string exchangeId = "gw-exchange-catalog-gate";
        const string exchangeAlias = "some-vendor/exchange-only-model";
        try
        {
            await SeedExchangeAsync(gatewayData.Database, configuration, exchangeId, exchangeAlias);
            var resolver = new ModelResolver(
                mapData, configuration, NullLogger<ModelResolver>.Instance, gatewayData);

            // 兑换所声明了它，但条目上没有放行标记 → 必须被这道门拦下并点名错误码。
            // 走对外模型那条线路（池退场后兑换所只剩这个入口），不再用 pinned 参数：
            // pinned 会先查 llmgw_platforms，而兑换所不在那张表里，于是在名录门之前
            // 就以「平台不存在」失败——那条用例会变成一条测不到门的绿灯（形状 4b）。
            var blocked = await resolver.ResolveAsync(Caller, ModelTypes.Chat);
            blocked.Success.ShouldBeFalse("兑换所里没盖过放行标记的别名不该被解析出来");
            blocked.FailureCode.ShouldBe(
                GatewayRouteFailure.ModelNotInCatalog,
                "拦下来还要点名是名录门拦的，否则管理员分不清是兑换所配错了还是这条别名不该用");

            // 补上标记 → 这道门不再拦。
            // 这里只断言「不再是名录门拦的」而不是断言解析成功：兑换所的执行还需要目标地址、
            // 凭据、转换器等一整套配置，那不是这条用例要验的东西，凑齐它们只会让判据变糊。
            await gatewayData.Database.GetCollection<BsonDocument>("llmgw_model_exchanges").UpdateOneAsync(
                Builders<BsonDocument>.Filter.Eq("_id", exchangeId),
                Builders<BsonDocument>.Update.Set("Models.0.AllowedOutsideCatalog", true));

            var afterStamp = await resolver.ResolveAsync(Caller, ModelTypes.Chat);
            afterStamp.FailureCode.ShouldNotBe(
                GatewayRouteFailure.ModelNotInCatalog,
                "盖过放行标记之后，名录门不该再拦它——拦的依据必须是标记本身");

            // 旧形态兑换所：别名只在 ModelAlias/ModelAliases 里，Models 数组根本不存在。
            // 解析器用 GetEffectiveModels() 选得出它，这道门若只读 Models 数组就会判它
            // 「没声明过」而拦下——存量兑换所在 enforce 档下当场全断。它们是逐条放行落地
            // **之前**由管理员声明的，与名录门上线前已入库的模型同一处境，必须放行。
            // 走它自己的调用方 → 它自己的对外模型 → 只有这一条候选，放行与否只能由这道门决定。
            var legacy = await resolver.ResolveAsync(LegacyCaller, ModelTypes.Chat);
            legacy.Success.ShouldBeTrue(legacy.ErrorMessage);
            legacy.ActualModel.ShouldBe(
                LegacyAlias,
                "旧形态兑换所的别名不该被这道门拦下：它没有地方盖逐条标记，而它确实是管理员声明过的");
        }
        finally
        {
            await client.DropDatabaseAsync(gatewayDatabaseName);
            await client.DropDatabaseAsync(mapDatabaseName);
        }
    }

    /// <summary>
    /// 兑换所那一支的种子：模型**只**活在兑换所文档里（llmgw_models 里没有它），
    /// 这正是走到「查不到任何文档」那一支的前提。
    /// </summary>
    private static async Task SeedExchangeAsync(
        IMongoDatabase database, IConfiguration configuration, string exchangeId, string alias)
    {
        await MarkCatalogMigrationsCompleteAsync(database);
        await database.GetCollection<GatewayAppCallerRecord>("llmgw_app_callers")
            .InsertOneAsync(new GatewayAppCallerRecord
            {
                TenantId = GatewayTenantDefaults.InternalTenantId,
                AppCallerCode = Caller,
                RequestType = ModelTypes.Chat,
                Status = "configured",
                ModelPoolId = PoolId,
            });
        await database.GetCollection<GatewayAppCallerRecord>("llmgw_app_callers")
            .InsertOneAsync(new GatewayAppCallerRecord
            {
                TenantId = GatewayTenantDefaults.InternalTenantId,
                AppCallerCode = LegacyCaller,
                RequestType = ModelTypes.Chat,
                Status = "configured",
            });

        // 两个对外模型，各挂一条指向兑换所的线路（新旧两种兑换所形态各一个）。
        //
        // 这里原本建的是模型池，靠池成员的 PlatformId 指到兑换所。池退场后兑换所的入口
        // 只剩「对外模型挂一条 TargetKind=exchange 的线路」，所以构造跟着换——
        // 要验的事没变：兑换所里没盖过放行标记的别名，名录门必须拦下并点名是它拦的。
        await InsertAsync(database, "llmgw_logical_models", new GatewayLogicalModel
        {
            Id = LogicalModelId,
            PublicId = "catalog-gate-exchange",
            PublicIdNormalized = "catalog-gate-exchange",
            Name = "名录门兑换所用例",
            ModelType = ModelTypes.Chat,
            Capabilities = ["chat"],
            IsDefaultForType = true,
            Enabled = true,
        });
        await InsertAsync(database, "llmgw_model_offerings", new GatewayModelOffering
        {
            Id = "catalog-gate-exchange-offering",
            LogicalModelId = LogicalModelId,
            TargetId = exchangeId,
            TargetKind = "exchange",
            UpstreamModelId = alias,
            Protocol = "openai",
            Enabled = true,
            Priority = 10,
            HealthStatus = ModelHealthStatus.Healthy,
        });
        // 旧形态兑换所必须挂在**另一个**对外模型下，由另一个调用方认领。
        // 第一版把两条线路挂在同一个对外模型上，结果是：新形态那条确实被名录门拦了，
        // 而旧形态这条按设计放行、顺位顶了上来，整条解析成功——用例断言的「被拦下」于是判假，
        // 我一度据此写了「名录门在线路路径上漏了兑换所」的结论，那个结论不成立。
        // 拆开之后两条断言各自只剩一条候选，各测各的（形状 4b：候选还有别人时，断言测不到被测项）。
        await InsertAsync(database, "llmgw_logical_models", new GatewayLogicalModel
        {
            Id = LegacyLogicalModelId,
            PublicId = "catalog-gate-exchange-legacy",
            PublicIdNormalized = "catalog-gate-exchange-legacy",
            Name = "名录门旧形态兑换所用例",
            ModelType = ModelTypes.Chat,
            Capabilities = ["chat"],
            DefaultForAppCallerCodes = [LegacyCaller],
            Enabled = true,
        });
        await InsertAsync(database, "llmgw_model_offerings", new GatewayModelOffering
        {
            Id = "catalog-gate-legacy-offering",
            LogicalModelId = LegacyLogicalModelId,
            TargetId = LegacyExchangeId,
            TargetKind = "exchange",
            UpstreamModelId = LegacyAlias,
            Protocol = "openai",
            Enabled = true,
            Priority = 10,
            HealthStatus = ModelHealthStatus.Healthy,
        });

        // TargetUrl 与可解密的 TargetApiKeyEncrypted 是**必填**：缺任一项，解析在名录门之前
        // 就以 OfferingUnresolvable 失败了，这条用例会变成一条测不到门的绿灯（形状 4b）。
        await database.GetCollection<BsonDocument>("llmgw_model_exchanges").InsertOneAsync(new BsonDocument
        {
            { "_id", exchangeId },
            { "TenantId", GatewayTenantDefaults.InternalTenantId },
            { "Name", "名录门兑换所用例" },
            { "Enabled", true },
            { "TargetUrl", "https://catalog-gate-exchange.example.test/v1/models/{model}" },
            { "TargetApiKeyEncrypted", ApiKeyCryptoKeyRing.Encrypt("sk-catalog-gate-exchange", configuration) },
            { "TargetAuthScheme", "Bearer" },
            {
                "Models", new BsonArray
                {
                    // 刻意不带 AllowedOutsideCatalog：这就是「绕过盖戳」的形态。
                    new BsonDocument
                    {
                        { "ModelId", alias },
                        { "ModelType", ModelTypes.Chat },
                        { "Enabled", true },
                    },
                }
            },
        });

        // 旧形态：**没有** Models 数组，别名活在 ModelAlias 里。
        // GetEffectiveModels() 会把它合成出来，只读 Models 数组的判据则完全看不见它。
        await database.GetCollection<BsonDocument>("llmgw_model_exchanges").InsertOneAsync(new BsonDocument
        {
            { "_id", LegacyExchangeId },
            { "TenantId", GatewayTenantDefaults.InternalTenantId },
            { "Name", "旧形态兑换所用例" },
            { "Enabled", true },
            { "ModelAlias", LegacyAlias },
            { "TargetUrl", "https://catalog-gate-legacy.example.test/v1/models/{model}" },
            { "TargetApiKeyEncrypted", ApiKeyCryptoKeyRing.Encrypt("sk-catalog-gate-legacy", configuration) },
            { "TargetAuthScheme", "Bearer" },
        });
    }

    /// <summary>
    /// 控制台那几条「给存量补放行标记」的迁移已经跑完的样子。
    ///
    /// 数据面要拦人，前提是补标记这件事真的做完了（见 ModelResolver.CatalogGateEnforcesAsync）：
    /// 控制台与 serving 是两个容器、没有启动顺序，控制台没迁完就开拦，存量模型会集体误伤。
    /// 所以凡是要断言「拦得住」的用例，都得先把这个前提摆出来——不摆就说明不了拦是对的。
    /// </summary>
    private static async Task MarkCatalogMigrationsCompleteAsync(IMongoDatabase database)
    {
        var migrations = database.GetCollection<BsonDocument>(GatewayCatalogMigrations.CollectionName);
        foreach (var id in GatewayCatalogMigrations.RequiredIds)
        {
            await migrations.InsertOneAsync(new BsonDocument
            {
                { "_id", id },
                { "ClaimedAt", DateTime.UtcNow },
                { GatewayCatalogMigrations.CompletedAtField, DateTime.UtcNow },
            });
        }
    }

    private static async Task SeedAsync(IMongoDatabase database, IConfiguration configuration)
    {
        await MarkCatalogMigrationsCompleteAsync(database);
        await database.GetCollection<GatewayAppCallerRecord>("llmgw_app_callers")
            .InsertOneAsync(new GatewayAppCallerRecord
            {
                TenantId = GatewayTenantDefaults.InternalTenantId,
                AppCallerCode = Caller,
                RequestType = ModelTypes.Chat,
                Status = "configured",
                ModelPoolId = PoolId,
            });

        // 一个对外模型 + 两条线路：名录内的顺位在前，名录外未放行的在后。
        // 这里原本建的是模型池；池退场后，「一条链上混进一个过不了名录门的成员」
        // 换成「一个对外模型下挂着一条过不了门的线路」——要防的事没变。
        await InsertAsync(database, "llmgw_logical_models", new GatewayLogicalModel
        {
            Id = LogicalModelId,
            PublicId = "catalog-gate",
            PublicIdNormalized = "catalog-gate",
            Name = "名录门用例",
            ModelType = ModelTypes.Chat,
            Capabilities = ["chat"],
            IsDefaultForType = true,
            Enabled = true,
        });
        await InsertAsync(database, "llmgw_model_offerings", new GatewayModelOffering
        {
            Id = "catalog-gate-offering-in",
            LogicalModelId = LogicalModelId,
            TargetId = CatalogModelId,
            TargetKind = "model",
            Protocol = "openai",
            Enabled = true,
            Priority = 10,
            HealthStatus = ModelHealthStatus.Healthy,
        });
        await InsertAsync(database, "llmgw_model_offerings", new GatewayModelOffering
        {
            Id = "catalog-gate-offering-out",
            LogicalModelId = LogicalModelId,
            TargetId = OutsideModelId,
            TargetKind = "model",
            Protocol = "openai",
            Enabled = true,
            Priority = 20,
            HealthStatus = ModelHealthStatus.Healthy,
        });

        var encryptedKey = ApiKeyCryptoKeyRing.Encrypt("sk-catalog-gate-test", configuration);
        await InsertAsync(database, "llmgw_platforms", new LLMPlatform
        {
            Id = PlatformId,
            Name = "Catalog Gate Platform",
            PlatformType = "openai",
            ApiUrl = "https://catalog-gate.example.test/v1",
            ApiKeyEncrypted = encryptedKey,
            Enabled = true,
        });

        // 同名诱饵：24 条同名、但挂在**别的** Provider 下的模型文档，先于真正那条写进去。
        // 它们不进池、不影响解析，唯一作用是让「先按名字取一页、再在内存里按 Provider 过滤」
        // 这种写法暴露出来——那样取到的一页里根本没有当前 Provider 的记录，过滤后为空、
        // 判成「管不着」，于是下面第二步该被拦的模型反而放行。Provider 收窄必须写进
        // Mongo 谓词、在 Limit 之前生效，这一批诱饵就是它的红绿闭环。
        for (var i = 0; i < 24; i++)
        {
            await InsertAsync(database, "llmgw_models", new LLMModel
            {
                Id = $"catalog-gate-decoy-{i}",
                Name = OutsideModel,
                ModelName = OutsideModel,
                PlatformId = $"{PlatformId}-decoy-{i}",
                Protocol = "openai",
                Enabled = true,
            });
        }

        // 两条模型文档都**不带**放行标记：名录内那条靠名录放行，名录外那条正是要被拦的形态。
        foreach (var name in new[] { CatalogModel, OutsideModel })
        {
            await InsertAsync(database, "llmgw_models", new LLMModel
            {
                Id = $"catalog-gate-{name.Replace('/', '-')}",
                Name = name,
                ModelName = name,
                PlatformId = PlatformId,
                Protocol = "openai",
                Enabled = true,
            });
        }
    }

    private static async Task InsertAsync<T>(IMongoDatabase database, string collection, T value)
    {
        var document = value!.ToBsonDocument();
        document["TenantId"] = GatewayTenantDefaults.InternalTenantId;
        await database.GetCollection<BsonDocument>(collection).InsertOneAsync(document);
    }
}
