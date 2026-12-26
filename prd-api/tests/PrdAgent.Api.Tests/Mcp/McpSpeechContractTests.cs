using System.Text.Json;
using System.Text.Json.Nodes;
using PrdAgent.Api.Controllers;
using PrdAgent.Api.Mcp;
using PrdAgent.Api.Services.Mcp;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Mcp;

public sealed class McpSpeechContractTests
{
    [Fact]
    public void GenerateOnlyGrantDiscoversReadToolsButReadOnlyCannotGenerate()
    {
        Assert.True(McpCapabilityCatalog.ScopeSatisfies(new[] { McpCapabilityCatalog.ScopeSpeechGenerate }, McpCapabilityCatalog.ScopeSpeechRead));
        Assert.False(McpCapabilityCatalog.ScopeSatisfies(new[] { McpCapabilityCatalog.ScopeSpeechRead }, McpCapabilityCatalog.ScopeSpeechGenerate));
        var capability = McpCapabilityCatalog.All.Single(x => x.Key == "speech");
        Assert.Equal(6, McpCapabilityCatalog.ToolsOf(capability).Count);
        Assert.DoesNotContain(McpCapabilityCatalog.ToolsOf(capability), x => x.PathTemplate.Contains("settings"));
    }

    [Fact]
    public void CapabilitiesSupportsQuickCreationAndVoiceQueriesWithoutChangingTheDefaultRequest()
    {
        var tool = McpBuiltinTools.All.Single(x => x.Name == "map_speech_capabilities");
        var schema = McpGatewayController.BuiltinToolToJson(tool)["inputSchema"]!["properties"]!;
        Assert.Equal("string", schema["voice"]!["type"]!.GetValue<string>());
        Assert.Equal("boolean", schema["quickCreationOnly"]!["type"]!.GetValue<string>());
        Assert.Equal("/api/open/speech/capabilities", McpGatewayController.BuildBuiltinRequest(tool, new()).path);
        const string name = "湾湾小何 & A+";
        var request = McpGatewayController.BuildBuiltinRequest(tool, new JsonObject
        {
            ["voice"] = name, ["quickCreationOnly"] = true,
        });
        Assert.Null(request.err);
        Assert.Null(request.body);
        Assert.Equal($"/api/open/speech/capabilities?voice={Uri.EscapeDataString(name)}&quickCreationOnly=true", request.path);
    }

    [Fact]
    public void UnknownProviderFeatureIsRejectedInsteadOfSilentlyDropped()
    {
        var tool = McpBuiltinTools.All.Single(x => x.Name == "map_speech_generate");
        var schema = McpGatewayController.BuiltinToolToJson(tool)["inputSchema"]!;
        Assert.False(schema["additionalProperties"]!.GetValue<bool>());
        var request = McpGatewayController.BuildBuiltinRequest(tool, new JsonObject { ["text"] = "需要朗读", ["unsupported_feature"] = true });
        Assert.NotNull(request.err);
        Assert.Null(request.body);
        var accepted = McpGatewayController.BuildBuiltinRequest(tool, new JsonObject { ["text"] = "需要朗读", ["speed"] = 1.25 });
        Assert.Null(accepted.err);
        Assert.Equal(1.25, accepted.body!["speed"]!.GetValue<double>());
    }

    [Fact]
    public void SpeechAuditDoesNotCopyNarrationOrVoiceInstructions()
    {
        var preview = McpUsageService.SummarizeArguments(new JsonObject
        {
            ["text"] = "私密朗读稿", ["instructions"] = "私密风格要求", ["voiceId"] = "configured-voice", ["speed"] = 1,
        }, "map_speech_generate");
        Assert.DoesNotContain("私密朗读稿", preview!);
        Assert.DoesNotContain("私密风格要求", preview!);
        Assert.Contains("configured-voice", preview!);
    }

    [Theory]
    [InlineData("queued")]
    [InlineData("completed")]
    [InlineData("failed")]
    [InlineData("unknown")]
    public void AsyncArtifactPreservesTaskStatusAlongsideHistoryLink(string status)
    {
        var body = JsonSerializer.Serialize(new { success = true, data = new { runId = "run-1", title = "旁白", status } });
        var artifact = McpArtifactExtractor.Extract("map_speech_get_run", false, body);
        Assert.Equal("audio-run", artifact.Kind);
        Assert.Equal(status, artifact.Status);
        Assert.Equal("/mcp-console?tab=speech&run=run-1", artifact.Url);
    }

    [Fact]
    public void DirectRequestCannotSupplyEndpointOrCredentials()
    {
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<SpeechCreateRequest>(
            """{"text":"朗读稿","endpoint":"https://untrusted.example","apiKey":"do-not-accept"}""",
            new JsonSerializerOptions(JsonSerializerDefaults.Web)));
    }

    [Fact]
    public void CrossProfileVoiceLookupResolvesByVoiceIdOrNameWithoutSilentSubstitution()
    {
        var settings = new SpeechSettings
        {
            Profiles =
            [
                new SpeechProfile
                {
                    Id = "xiaohe-3", Name = "小何3.0", Enabled = true, IsDefault = true, DefaultVoiceId = "saturn_zh_female_xiaohe_3",
                    Voices = [new() { Id = "saturn_zh_female_xiaohe_3", Name = "小何3.0" }],
                },
                new SpeechProfile
                {
                    Id = "doubao-1", Name = "豆包配音", Enabled = true, IsDefault = false, DefaultVoiceId = "zh_female_wanwanxiaohe_moon_bigtts",
                    Voices =
                    [
                        new() { Id = "zh_female_wanwanxiaohe_moon_bigtts", Name = "湾湾小何" },
                        new() { Id = "zh_male_yuanboxiaoshu_moon_bigtts", Name = "渊博小叔" },
                    ],
                },
            ],
        };

        // 省略 profileId 与 voiceId 时走默认能力
        var def = PrdAgent.Api.Services.Speech.SpeechGenerationService.SelectProfileAndVoice(settings, null, null);
        Assert.Equal("xiaohe-3", def.Profile.Id);
        Assert.Null(def.VoiceId);

        // 按音色名称跨能力精确匹配
        var byName = PrdAgent.Api.Services.Speech.SpeechGenerationService.SelectProfileAndVoice(settings, null, "渊博小叔");
        Assert.Equal("doubao-1", byName.Profile.Id);
        Assert.Equal("zh_male_yuanboxiaoshu_moon_bigtts", byName.VoiceId);

        // 按音色 ID 跨能力精确匹配
        var byId = PrdAgent.Api.Services.Speech.SpeechGenerationService.SelectProfileAndVoice(settings, null, "zh_female_wanwanxiaohe_moon_bigtts");
        Assert.Equal("doubao-1", byId.Profile.Id);
        Assert.Equal("zh_female_wanwanxiaohe_moon_bigtts", byId.VoiceId);

        // 不存在的音色保持原值，让 ResolveOptions 明确报错，绝不静默替换
        var unknown = PrdAgent.Api.Services.Speech.SpeechGenerationService.SelectProfileAndVoice(settings, null, "不存在的音色");
        Assert.Equal("xiaohe-3", unknown.Profile.Id);
        Assert.Equal("不存在的音色", unknown.VoiceId);
    }

    [Fact]
    public void StarterSelectionPrioritizesFullVoiceCatalogAndKeepsAllVerifiedPoolsInAdditionalStarters()
    {
        var xiaohe2 = PrdAgent.Api.Services.Speech.SpeechVoiceCatalog.StarterForResource("doubao-tts-2.0", PrdAgent.Core.Services.DoubaoSpeech.Resource2);
        var doubao1 = PrdAgent.Api.Services.Speech.SpeechVoiceCatalog.StarterForResource("doubao-tts-1.0", null);
        var xiaohe3 = PrdAgent.Api.Services.Speech.SpeechVoiceCatalog.StarterForResource("doubao-tts-3.0", PrdAgent.Core.Services.DoubaoSpeech.Resource3);

        // 全新环境：默认首选 32 音色的豆包配音，且其余线路都在 additionalStarters 中可一键添加
        var fresh = PrdAgent.Api.Controllers.Api.McpSpeechController.SelectStarters([], [xiaohe2, doubao1, xiaohe3]);
        Assert.NotNull(fresh.Starter);
        Assert.Equal("doubao-tts-1.0", fresh.Starter!.ModelPoolId);
        Assert.True(fresh.Starter.Voices.Count >= 30);
        Assert.Equal(3, fresh.AdditionalStarters.Count);
        Assert.True(fresh.Starter.IsDefault);
        Assert.False(fresh.AdditionalStarters.Single(s => s.ModelPoolId == "doubao-tts-2.0").IsDefault);

        // 仅配了单音色小何2.0 的存量环境：additionalStarters 保留 32 音色豆包配音与小何3.0
        var existing = new[] { PrdAgent.Api.Services.Speech.SpeechVoiceCatalog.StarterForResource("doubao-tts-2.0", PrdAgent.Core.Services.DoubaoSpeech.Resource2) };
        var partial = PrdAgent.Api.Controllers.Api.McpSpeechController.SelectStarters(existing,
        [
            PrdAgent.Api.Services.Speech.SpeechVoiceCatalog.StarterForResource("doubao-tts-2.0", PrdAgent.Core.Services.DoubaoSpeech.Resource2),
            PrdAgent.Api.Services.Speech.SpeechVoiceCatalog.StarterForResource("doubao-tts-1.0", null),
            PrdAgent.Api.Services.Speech.SpeechVoiceCatalog.StarterForResource("doubao-tts-3.0", PrdAgent.Core.Services.DoubaoSpeech.Resource3),
        ]);
        Assert.Null(partial.Starter);
        Assert.Equal(["doubao-tts-1.0", "doubao-tts-3.0"], partial.AdditionalStarters.Select(s => s.ModelPoolId).ToArray());
        Assert.All(partial.AdditionalStarters, s => Assert.False(s.IsDefault));
    }
}
