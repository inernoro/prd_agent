using System.Runtime.CompilerServices;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.LlmGateway;
using Xunit;

namespace PrdAgent.Tests;

public class ModelCatalogContractProbeTests
{
    [Fact]
    public async Task LiteraryFocusReadsOnlyOneSelectorAndNeverClaimsRecoveryLease()
    {
        var catalog = new FakeCatalog(false, healthStatus: "Unavailable", duplicateDisplayNames: true);
        var gateway = new FakeGateway(healthStatus: "Unavailable", includeSecondary: true);
        var result = await new ModelCatalogContractProbe(catalog, gateway).CheckLiteraryChatAsync(default);

        Assert.Equal(1, result.TargetCount);
        Assert.Equal(2, result.CatalogEntryCount);
        Assert.Equal(new LiteraryChatAvailability(2, 0, 2, 0, false), result.LiteraryChat);
        Assert.Single(result.Failures, f => f.EndsWith(":MODEL_UNAVAILABLE", StringComparison.Ordinal));
        Assert.Single(gateway.CatalogCalls);
        Assert.Empty(gateway.ResolveCalls);
    }

    [Fact]
    public async Task CheckAsync_PassesWhenEverySelectorUsesResolvablePublicId()
    {
        var catalog = new FakeCatalog(useDisplayNameAsMemberId: false);
        var gateway = new FakeGateway();
        var probe = new ModelCatalogContractProbe(catalog, gateway);

        var result = await probe.CheckAsync();

        Assert.Equal(0, result.FailureCount);
        Assert.Equal(5, result.TargetCount);
        Assert.Equal(5, result.CatalogEntryCount);
        Assert.Empty(result.Failures);
        Assert.Equal(new LiteraryChatAvailability(1, 1, 0, 0, true), result.LiteraryChat);
        Assert.Equal(5, gateway.CatalogCalls.Count);
        Assert.Empty(gateway.ResolveCalls);
    }

    [Fact]
    public async Task CheckAsync_FailsWhenSelectorLeaksDisplayNameInsteadOfPublicId()
    {
        var catalog = new FakeCatalog(useDisplayNameAsMemberId: true);
        var gateway = new FakeGateway();
        var probe = new ModelCatalogContractProbe(catalog, gateway);

        var result = await probe.CheckAsync();

        Assert.Equal(5, result.FailureCount);
        Assert.All(result.Failures, failure => Assert.EndsWith(":IDENTIFIER_DRIFT", failure));
        Assert.Equal(5, gateway.CatalogCalls.Count);
        Assert.Empty(gateway.ResolveCalls);
    }

    [Fact]
    public async Task CheckAsync_FailsWhenCatalogDefaultDiffersFromRuntimeDefault()
    {
        var catalog = new FakeCatalog(useDisplayNameAsMemberId: false);
        var gateway = new FakeGateway(automaticPublicId: "different-default");
        var probe = new ModelCatalogContractProbe(catalog, gateway);

        var result = await probe.CheckAsync();

        Assert.Equal(5, result.FailureCount);
        Assert.All(result.Failures, failure => Assert.EndsWith(":DEFAULT_RUNTIME_MISMATCH", failure));
        Assert.Empty(gateway.ResolveCalls);
    }

    [Fact]
    public async Task CheckAsync_FailsWhenEveryBusinessCatalogIsEmpty()
    {
        var catalog = new FakeCatalog(useDisplayNameAsMemberId: false, returnEmpty: true);
        var gateway = new FakeGateway();
        var probe = new ModelCatalogContractProbe(catalog, gateway);

        var result = await probe.CheckAsync();

        Assert.Equal(5, result.FailureCount);
        Assert.Equal(0, result.CatalogEntryCount);
        Assert.Null(result.LiteraryChat);
        Assert.All(result.Failures, failure => Assert.EndsWith(":CATALOG_EMPTY", failure));
        Assert.Empty(gateway.ResolveCalls);
    }

    [Fact]
    public async Task CheckAsync_FailsButKeepsCatalogVisibleWhenModelIsUnavailable()
    {
        var catalog = new FakeCatalog(useDisplayNameAsMemberId: false, healthStatus: "Unavailable");
        var gateway = new FakeGateway(healthStatus: "Unavailable");
        var probe = new ModelCatalogContractProbe(catalog, gateway);

        var result = await probe.CheckAsync();

        Assert.Equal(5, result.CatalogEntryCount);
        Assert.Equal(5, result.FailureCount);
        Assert.All(result.Failures, failure => Assert.EndsWith(":MODEL_UNAVAILABLE", failure));
        Assert.Equal(new LiteraryChatAvailability(1, 0, 1, 0, false), result.LiteraryChat);
        Assert.Empty(gateway.ResolveCalls);
    }

    [Fact]
    public async Task CheckAsync_AllowsFriendlyDisplayNamesThatDifferFromStableIds()
    {
        var catalog = new FakeCatalog(useDisplayNameAsMemberId: false, displayNameDrift: true);
        var gateway = new FakeGateway();
        var probe = new ModelCatalogContractProbe(catalog, gateway);

        var result = await probe.CheckAsync();

        Assert.Equal(0, result.FailureCount);
    }

    [Fact]
    public async Task CheckAsync_FailsWhenSelectorContainsDuplicateDisplayNames()
    {
        var catalog = new FakeCatalog(useDisplayNameAsMemberId: false, duplicateDisplayNames: true);
        var gateway = new FakeGateway(includeSecondary: true);
        var probe = new ModelCatalogContractProbe(catalog, gateway);

        var result = await probe.CheckAsync();

        Assert.Equal(5, result.FailureCount);
        Assert.Equal(5, result.Failures.Count(failure => failure.EndsWith(":DUPLICATE_DISPLAY_NAME")));
    }

    [Fact]
    public async Task CheckAsync_FailsWhenAliasesShareTheSamePhysicalOffering()
    {
        var catalog = new FakeCatalog(useDisplayNameAsMemberId: false, duplicatePhysicalOffering: true);
        var gateway = new FakeGateway(includeSecondary: true);
        var probe = new ModelCatalogContractProbe(catalog, gateway);

        var result = await probe.CheckAsync();

        Assert.Equal(5, result.FailureCount);
        Assert.All(result.Failures, failure => Assert.EndsWith(":DUPLICATE_PHYSICAL_OFFERING", failure));
    }

    private sealed class FakeCatalog(
        bool useDisplayNameAsMemberId,
        bool returnEmpty = false,
        string healthStatus = "Healthy",
        bool displayNameDrift = false,
        bool duplicateDisplayNames = false,
        bool duplicatePhysicalOffering = false) : IModelPoolQueryService
    {
        public Task<List<ModelPoolForAppResult>> GetModelPoolsAsync(
            string? appCallerCode,
            string modelType,
            CancellationToken ct = default)
        {
            if (returnEmpty)
            {
                return Task.FromResult(new List<ModelPoolForAppResult>());
            }

            var publicId = PublicId(appCallerCode);
            var pools = new List<ModelPoolForAppResult>
            {
                new()
                {
                    Id = $"logical-{publicId}",
                    Name = displayNameDrift || duplicateDisplayNames ? "营销别名" : publicId,
                    Code = publicId,
                    ModelType = modelType,
                    IsDefault = true,
                    IsDefaultForType = true,
                    ResolutionType = "LogicalModel",
                    Models =
                    [
                        new()
                        {
                            ModelId = useDisplayNameAsMemberId ? "provider/Display-Name" : publicId,
                            PlatformId = "logical-model",
                            ActualModelId = $"actual-{publicId}",
                            ActualPlatformId = "provider-primary",
                            HealthStatus = healthStatus,
                        },
                    ],
                },
            };
            if (duplicateDisplayNames || duplicatePhysicalOffering)
            {
                pools.Add(new ModelPoolForAppResult
                {
                    Id = $"logical-{publicId}-secondary",
                    Name = duplicateDisplayNames ? "营销别名" : "另一个官方展示名",
                    Code = $"{publicId}-secondary",
                    ModelType = modelType,
                    IsDefault = false,
                    IsDefaultForType = false,
                    ResolutionType = "LogicalModel",
                    Models =
                    [
                        new()
                        {
                            ModelId = $"{publicId}-secondary",
                            PlatformId = "logical-model",
                            ActualModelId = duplicatePhysicalOffering
                                ? $"actual-{publicId}"
                                : $"actual-{publicId}-secondary",
                            ActualPlatformId = "provider-primary",
                            HealthStatus = healthStatus,
                        },
                    ],
                });
            }
            return Task.FromResult(pools);
        }
    }

    [Fact]
    public async Task PreviewStreamReceivesFinalPhysicalRouteFromGatewayAndProbesNeverExecute()
    {
        var gateway = new FakeGateway(healthStatus: "Unavailable");
        var catalog = new FakeCatalog(false, healthStatus: "Unavailable");
        var focus = await new ModelCatalogContractProbe(catalog, gateway).CheckLiteraryChatAsync(default);
        var route = Assert.Single(focus.LiteraryRoutes);
        Assert.True(route.IsDefault);
        Assert.DoesNotContain("provider-primary", System.Text.Json.JsonSerializer.Serialize(focus));
        Assert.Empty(gateway.ResolveCalls);
        var client = new GatewayLLMClient(gateway, AppCallerRegistry.LiteraryAgent.Content.Chat, "chat",
            includeThinking: true, expectedModel: route.PublicId);
        var chunks = new List<LLMStreamChunk>();
        await foreach (var chunk in client.StreamGenerateAsync("system", [new() { Role = "user", Content = "test" }], false))
            chunks.Add(chunk);
        Assert.Equal(["start", "delta", "done"], chunks.Select(x => x.Type));
        var expected = StreamRouteReceipt.Create(route.PublicId, route.Platform, route.Model, true, false);
        Assert.Equal(expected, chunks[0].RouteReceipt);
        var json = new System.Text.Json.JsonSerializerOptions();
        var start = GatewayClientStreamProtocol.Encode(chunks[0], json);
        var received = GatewayClientStreamProtocol.Decode(start, json);
        Assert.Equal(expected, received?.RouteReceipt);
        Assert.DoesNotContain("provider-primary", start);
        Assert.DoesNotContain("server-only", start);
        var previous = System.Text.Json.JsonSerializer.Serialize(chunks[0]);
        Assert.Null(GatewayClientStreamProtocol.Decode(previous, json)?.RouteReceipt);
        Assert.Equal(previous, System.Text.Json.JsonSerializer.Serialize(received));
        Assert.DoesNotContain("RouteReceipt", System.Text.Json.JsonSerializer.Serialize(chunks));
        Assert.Equal("one", GatewayClientStreamProtocol.Decode(GatewayClientStreamProtocol.Encode(chunks[1], json), json)?.Content);
    }

    private sealed class FakeGateway(
        string? automaticPublicId = null,
        string healthStatus = "Healthy",
        bool includeSecondary = false) : ILlmGateway
    {
        public List<(string AppCallerCode, string? ExpectedModel)> ResolveCalls { get; } = [];
        public List<string> CatalogCalls { get; } = [];

        public Task<GatewayModelResolution> ResolveModelAsync(
            string appCallerCode,
            string modelType,
            string? expectedModel = null,
            string? pinnedPlatformId = null,
            string? pinnedModelId = null,
            CancellationToken ct = default)
        {
            ResolveCalls.Add((appCallerCode, expectedModel));
            var publicId = expectedModel ?? automaticPublicId ?? PublicId(appCallerCode);
            return Task.FromResult(new GatewayModelResolution
            {
                Success = true,
                LogicalModelPublicId = publicId,
                ActualModel = "provider/actual-model",
                ActualPlatformId = "provider",
                ResolutionType = "LogicalModel",
            });
        }

        public Task<List<AvailableModelPool>> GetAvailablePoolsAsync(
            string appCallerCode,
            string modelType,
            CancellationToken ct = default)
        {
            CatalogCalls.Add(appCallerCode);
            var catalogPublicId = PublicId(appCallerCode);
            var runtimeDefault = automaticPublicId ?? catalogPublicId;
            var pools = new List<AvailableModelPool>
            {
                CreateRuntimePool(catalogPublicId, isDefault: runtimeDefault == catalogPublicId, healthStatus),
            };
            if (includeSecondary)
            {
                pools.Add(CreateRuntimePool($"{catalogPublicId}-secondary", isDefault: false, healthStatus));
            }
            if (!string.Equals(runtimeDefault, catalogPublicId, StringComparison.Ordinal))
            {
                pools.Add(CreateRuntimePool(runtimeDefault, isDefault: true, healthStatus));
            }
            return Task.FromResult(pools);
        }

        private static AvailableModelPool CreateRuntimePool(string publicId, bool isDefault, string healthStatus)
            => new()
            {
                Id = $"logical-{publicId}",
                Name = publicId,
                Code = publicId,
                ResolutionType = "LogicalModel",
                IsDefault = isDefault,
                Models =
                [
                    new PoolModelInfo
                    {
                        ModelId = publicId,
                        PlatformId = "logical-model",
                        ActualModelId = $"actual-{publicId}",
                        ActualPlatformId = "provider-primary",
                        HealthStatus = healthStatus,
                    },
                ],
            };

        public Task<GatewayResponse> SendAsync(GatewayRequest request, CancellationToken ct = default)
            => throw new NotSupportedException();

        public async IAsyncEnumerable<GatewayStreamChunk> StreamAsync(
            GatewayRequest request,
            [EnumeratorCancellation] CancellationToken ct = default)
        {
            await Task.CompletedTask;
            yield return GatewayStreamChunk.Start(new GatewayModelResolution
            {
                LogicalModelPublicId = request.ExpectedModel,
                ActualPlatformId = "provider-primary",
                ActualPlatformName = "Provider display label",
                ActualModel = $"actual-{request.ExpectedModel}",
                OfferingId = "server-only",
                Success = true,
                HealthStatus = healthStatus,
            });
            yield return GatewayStreamChunk.Text("one");
            yield return GatewayStreamChunk.Done("stop", null);
        }

        public Task<GatewayRawResponse> SendRawWithResolutionAsync(
            GatewayRawRequest request,
            GatewayModelResolution resolution,
            CancellationToken ct = default)
            => throw new NotSupportedException();

        public PrdAgent.Core.Interfaces.ILLMClient CreateClient(
            string appCallerCode,
            string modelType,
            int maxTokens = 4096,
            double temperature = 0.2,
            bool includeThinking = false,
            string? expectedModel = null,
            string? pinnedPlatformId = null,
            string? pinnedModelId = null)
            => throw new NotSupportedException();
    }

    private static string PublicId(string? appCallerCode)
        => $"public-{(appCallerCode ?? "unknown").Replace('.', '-').Replace(':', '-')}";
}
