using System.Collections.Concurrent;
using System.Text;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services.Mcp;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using Shouldly;
using StackExchange.Redis;
using Xunit;

namespace PrdAgent.Api.Tests.Mcp;

public sealed class McpPairingTests
{
    private readonly ConcurrentDictionary<RedisKey, RedisValue> _cache = new();
    private readonly Mock<IAgentApiKeyService> _keys = new();
    private readonly McpPairingService _service;
    private const string TestKey = "sk-ak-synthetic-mcp-pairing-test";

    public McpPairingTests()
    {
        var db = new Mock<IDatabase>(MockBehavior.Strict);
        db.Setup(d => d.StringSetAsync(It.IsAny<RedisKey>(), It.IsAny<RedisValue>(),
                TimeSpan.FromHours(48), false, When.Always, CommandFlags.None))
            .Returns((RedisKey key, RedisValue value, TimeSpan? _, bool _, When _, CommandFlags _) =>
                Task.FromResult(_cache.TryAdd(key, value)));
        db.Setup(d => d.StringGetDeleteAsync(It.IsAny<RedisKey>(), CommandFlags.None))
            .Returns((RedisKey key, CommandFlags _) =>
                Task.FromResult(_cache.TryRemove(key, out var value) ? value : RedisValue.Null));
        _service = new McpPairingService(db.Object, _keys.Object);
    }

    [Fact]
    public async Task OnlyOneRedemption_AndNoReusableSecretInCache()
    {
        _keys.Setup(k => k.LookupByPlaintextAsync(TestKey, default))
            .ReturnsAsync(new AgentApiKeyLookupResult(new AgentApiKey { Id = "key-pair-1", OwnerUserId = "only-owner" }, false));
        _keys.Setup(k => k.MarkPairedAsync("key-pair-1", default)).Returns(Task.CompletedTask);
        var code = await _service.IssueAsync(TestKey);
        code.Length.ShouldBe(43);
        var record = _cache.Single();
        record.Key.ToString().ShouldNotContain(code);
        Encoding.UTF8.GetString((byte[])record.Value!).ShouldNotContain(TestKey);
        var results = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ =>
            Task.Run(() => _service.RedeemAsync(code, default))));
        results.OfType<string>().Single().ShouldBe(TestKey);
        _keys.Verify(k => k.LookupByPlaintextAsync(TestKey, default), Times.Once);
        _keys.Verify(k => k.MarkPairedAsync("key-pair-1", default), Times.Once);
        _cache.ShouldBeEmpty();
    }

    [Fact]
    public async Task RevocationExpiryAndInvalidCodesCannotProduceKeys()
    {
        var code = await _service.IssueAsync(TestKey);
        (await _service.RedeemAsync(null, default)).ShouldBeNull();
        (await _service.RedeemAsync(new string('!', 43), default)).ShouldBeNull();
        (await _service.RedeemAsync(code, default)).ShouldBeNull();
        _keys.Verify(k => k.LookupByPlaintextAsync(TestKey, default), Times.Once);
        code = await _service.IssueAsync(TestKey);
        _cache.Clear();
        (await _service.RedeemAsync(code, default)).ShouldBeNull();
        _keys.Verify(k => k.LookupByPlaintextAsync(TestKey, default), Times.Once);
    }

    [Fact]
    public void DailyPlanReusesTheSameGuideAndPreservesFilters()
    {
        var plan = DefectAgentController.BuildMcpDailyPlan("https://map.test/prefix/", "p1", "t2", "assigned,processing");
        plan.Split('\n').Length.ShouldBe(2);
        plan.ShouldStartWith("read https://map.test/prefix/api/official-skills/map-agent/SKILL.md\n");
        plan.ShouldContain("\"projectId\":\"p1\"");
        plan.ShouldContain("\"teamId\":\"t2\"");
        plan.ShouldContain("assigned,processing");
        plan.ShouldNotContain("{K}");
        plan.ShouldNotContain("Bearer");
    }
}
