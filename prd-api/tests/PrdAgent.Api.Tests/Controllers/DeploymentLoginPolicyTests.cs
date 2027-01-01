using System.Text.Json;
using Microsoft.Extensions.Configuration;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public class DeploymentLoginPolicyTests
{
    [Theory]
    [InlineData(true, false, true, true)]
    [InlineData(true, false, false, false)]
    [InlineData(true, true, false, true)]
    [InlineData(null, false, true, true)]
    [InlineData(false, true, true, false)]
    public async Task SharedEnterpriseSwitchProtectsOtherDeploymentsAndInheritedDefaults(
        bool? currentlyEnabled, bool legacyDisabled, bool otherDisabled, bool mustKeepEnterprise)
    {
        var defaults = new AppSettings { MiduoSsoEnabled = currentlyEnabled, PasswordLoginDisabled = legacyDisabled };
        var current = new DeploymentLoginPolicy { Id = "map:current", PasswordLoginDisabled = false };
        var other = new DeploymentLoginPolicy { Id = "map:other", PasswordLoginDisabled = otherDisabled };
        Assert.False(current.PasswordDisabled(defaults));
        var policies = new Mock<IMongoCollection<DeploymentLoginPolicy>>(MockBehavior.Strict);
        policies.Setup(p => p.CountDocumentsAsync(It.IsAny<FilterDefinition<DeploymentLoginPolicy>>(),
                It.Is<CountOptions>(o => o.Limit == 1), It.IsAny<CancellationToken>()))
            .Returns((FilterDefinition<DeploymentLoginPolicy> f, CountOptions _, CancellationToken _) =>
            {
                var match = Assert.IsType<ExpressionFilterDefinition<DeploymentLoginPolicy>>(f).Expression.Compile();
                return Task.FromResult(new[] { current, other }.LongCount(match));
            });
        Assert.Equal(mustKeepEnterprise,
            await DeploymentLoginPolicies.WouldDisableRequiredEnterpriseAsync(policies.Object, defaults, default));
    }

    [Fact]
    public void ScopeSurvivesUpgradesAndSeparatesDeploymentsAndBranches()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection().Build();
        config["Deployment:Identity"] = "merchant-one";
        var first = DeploymentLoginPolicies.Scope(config, null);
        config["GIT_COMMIT"] = "new-revision";
        Assert.Equal(first, DeploymentLoginPolicies.Scope(config, null));
        config["Deployment:Identity"] = "merchant-two";
        Assert.NotEqual(first, DeploymentLoginPolicies.Scope(config, null));
        Assert.NotEqual(first, DeploymentLoginPolicies.Scope(config, "merchant-one::main"));
        Assert.NotEqual(DeploymentLoginPolicies.Scope(config, "a::main"), DeploymentLoginPolicies.Scope(config, "b::main"));
        Assert.NotEqual(DeploymentLoginPolicies.Scope(config, "a::main"), DeploymentLoginPolicies.Scope(config, "a::feature"));
    }

    [Fact]
    public void LegacyPasswordSettingIsInheritedOnlyUntilDeploymentChoosesAndBreakGlassStillWorks()
    {
        var legacy = new AppSettings { PasswordLoginDisabled = true };
        var config = new ConfigurationBuilder().AddInMemoryCollection().Build();
        var policy = new DeploymentLoginPolicy();
        Assert.True(policy.PasswordDisabled(legacy));
        policy.PasswordLoginDisabled = false;
        Assert.False(policy.PasswordDisabled(legacy));
        Assert.True(legacy.PasswordLoginDisabled);
        policy.PasswordLoginDisabled = true;
        config["MAP_PASSWORD_LOGIN_BREAK_GLASS"] = "1";
        Assert.False(MiduoPlanetSsoController.ResolveOptions(legacy, config, policy).PasswordLoginDisabled);
        Assert.True(policy.PasswordDisabled(legacy));
    }

    [Fact]
    public void PageRoundTripsWithOrderWithoutExposingDeploymentOrWideningTheAvailableProviders()
    {
        var policy = new DeploymentLoginPolicy
        {
            Id = "deployment-id", UpdatedBy = "private-actor",
            Page = new() { Title = "登录", Notice = "请使用企业身份", MethodOrder = ["google", "miduo-planet"],
                MethodLabels = new() { ["google"] = "其他账号" } }
        };
        var saved = BsonSerializer.Deserialize<DeploymentLoginPolicy>(policy.ToBson());
        Assert.Equal(policy.Page.MethodOrder, saved.Page!.MethodOrder);
        Assert.Equal("其他账号", saved.Page.MethodLabels["google"]);
        Assert.True(saved.Allows("google"));
        Assert.False(saved.Allows("cds"));
        var config = new ConfigurationBuilder().AddInMemoryCollection().Build();
        Assert.False(MiduoPlanetSsoController.ResolveOptions(null, config, saved).Enabled);
        var enterprise = new AppSettings { MiduoSsoEnabled = true, MiduoSsoBaseUrl = "https://id.example.org",
            MiduoSsoAppCode = "test", MiduoSsoAppSecret = "private-secret", MiduoSsoRedirectUri = "https://site.example.org/login" };
        Assert.True(MiduoPlanetSsoController.ResolveOptions(enterprise, config, saved).Enabled);
        saved.Page.MethodOrder = ["google"];
        Assert.False(MiduoPlanetSsoController.ResolveOptions(enterprise, config, saved).Enabled);
        var response = JsonSerializer.Serialize(new SsoOptionsResponse { LoginPage = saved.Page });
        Assert.DoesNotContain("deployment-id", response);
        Assert.DoesNotContain("private-", response);
    }

    [Fact]
    public void RejectsUnknownDuplicateAndOversizedFieldsAndAllowsPasswordOnly()
    {
        LoginPageSettings page = new() { MethodOrder = [] };
        Assert.Null(DeploymentLoginPolicies.Validate(page, false));
        Assert.NotNull(DeploymentLoginPolicies.Validate(page, true));
        page.MethodOrder = ["google", "google"];
        Assert.NotNull(DeploymentLoginPolicies.Validate(page, true));
        page.MethodOrder = ["unknown"];
        Assert.NotNull(DeploymentLoginPolicies.Validate(page, false));
        page.MethodOrder = ["google", "passkey", "cds"];
        Assert.NotNull(DeploymentLoginPolicies.Validate(page, true));
        Assert.Null(DeploymentLoginPolicies.Validate(page, false));
        page.MethodOrder = ["miduo-planet", "google", "passkey"];
        Assert.Null(DeploymentLoginPolicies.Validate(page, true));
        page.MethodLabels = new() { ["unregistered"] = "test" };
        Assert.NotNull(DeploymentLoginPolicies.Validate(page, true));
        page.MethodLabels.Clear();
        page.Notice = new string('a', 201);
        Assert.NotNull(DeploymentLoginPolicies.Validate(page, false));
    }
}
