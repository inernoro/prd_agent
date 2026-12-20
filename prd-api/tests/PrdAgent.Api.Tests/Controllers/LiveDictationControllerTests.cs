using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Core.Services;
using PrdAgent.Infrastructure.Services;
using Xunit;
using Clip = PrdAgent.Api.Controllers.Api.LiveDictationBase.Clip;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class LiveDictationControllerTests
{
    private const string Caller = AppCallerRegistry.EmergenceExplorer.LiveDictation.Audio;
    private readonly Mock<ILlmGateway> _gateway = new(MockBehavior.Strict);
    private readonly LLMRequestContextAccessor _context = new();

    [NonController]
    private sealed class Subject(IConfiguration config, ILlmGateway gateway, LLMRequestContextAccessor context)
        : LiveDictationBase(config, gateway, context, NullLogger.Instance)
    {
        public Task<IActionResult> Get() => CheckAsync("visitor", default);
        public Task<IActionResult> Post(Clip clip) => ValidateClip(clip) is { } failure
            ? Task.FromResult(failure) : TranscribeAsync(clip, "visitor", default);
    }

    private Subject Service(IConfiguration? config = null) =>
        new(config ?? new ConfigurationManager(), _gateway.Object, _context);

    private static byte[] Speech(int length = 32000) => Enumerable.Repeat((byte)45, length).ToArray();
    private static JsonElement Value(IActionResult result) => JsonSerializer.SerializeToElement(
        Assert.IsType<ApiResponse<object>>(Assert.IsType<OkObjectResult>(result).Value).Data);

    [Fact]
    public async Task GuestRouteUsesSeparateSessionAndRejectsMissingCookie()
    {
        var scanner = new AdminControllerScanner(NullLogger<AdminControllerScanner>.Instance, typeof(LiveDictationController).Assembly);
        foreach (var method in new[] { "GET", "POST" })
        {
            Assert.Null(scanner.GetRequiredPermission("/api/live-preview/p123/dictation", method));
            Assert.Equal(AdminPermissionCatalog.EmergenceAgentUse,
                scanner.GetRequiredPermission("/api/emergence/live/dictation", method));
        }
        var guest = new LiveGuestDictationController(new ConfigurationManager(), _gateway.Object, _context,
            NullLogger<LiveGuestDictationController>.Instance, null!, null!, null!)
        {
            ControllerContext = new() { HttpContext = new DefaultHttpContext() }
        };
        var id = "p" + Guid.NewGuid().ToString("N");
        Assert.IsType<ObjectResult>(await guest.Mode(id, default));
        Assert.IsType<ObjectResult>(await guest.Dictate(id, new Clip(Speech(), "map"), default));
        _gateway.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task MemberCannotUseMapOutsideRoomOrThroughAgentKey()
    {
        var human = new LiveDictationController(new ConfigurationManager(), _gateway.Object, _context,
            NullLogger<LiveDictationController>.Instance, null!)
        {
            ControllerContext = new() { HttpContext = new DefaultHttpContext() }
        };
        var identity = new ClaimsIdentity([new Claim("sub", "member")], "unit");
        human.HttpContext.User = new ClaimsPrincipal(identity);
        Assert.IsType<ObjectResult>(await human.Dictate(new Clip(Speech(), "map"), default));
        identity.AddClaim(new Claim("authType", "agent-apikey"));
        Assert.IsType<ForbidResult>(await human.Dictate(new Clip(Speech(), "map", "active-room"), default));
        _gateway.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task PartialLocalSetupOrChangedDestinationNeverSendsAudio()
    {
        var config = new ConfigurationManager { ["LiveDictation:Port"] = "9123" };
        Assert.False(Value(await Service(config).Get()).GetProperty("available").GetBoolean());
        Assert.IsType<ObjectResult>(await Service(config).Post(new Clip(Speech(), "map")));
        config["LiveDictation:Key"] = new string('a', 32);
        Assert.Equal("local", Value(await Service(config).Get()).GetProperty("mode").GetString());
        Assert.IsType<ObjectResult>(await Service(config).Post(new Clip(Speech(), "map")));
        Assert.IsType<ObjectResult>(await Service().Post(new Clip(Speech(), "local")));
        Assert.IsType<ObjectResult>(await Service().Post(new Clip(Speech())));
        _gateway.VerifyNoOtherCalls();
    }

    [Theory]
    [InlineData(6398)]
    [InlineData(6401)]
    [InlineData(640002)]
    public async Task RejectsOutOfBoundsAndSilentPcmWithoutGatewayCalls(int size)
    {
        Assert.IsType<BadRequestObjectResult>(await Service().Post(new Clip(Speech(size), "map")));
        Assert.IsType<BadRequestObjectResult>(await Service().Post(new Clip(new byte[32000], "map")));
        _gateway.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task MetadataOnlyPreflightChecksAsrProtocol()
    {
        _gateway.SetupSequence(g => g.ResolveModelMetadataAsync(Caller, ModelTypes.Asr, null, null, null, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new GatewayModelResolution { Success = true, ActualModel = "whisper-1" })
            .ReturnsAsync(new GatewayModelResolution { Success = true, ActualModel = "whisper-1", OfferingEndpointPath = "/v1/chat/completions" });
        var service = Service();
        var mode = Value(await service.Get());
        Assert.True(mode.GetProperty("available").GetBoolean());
        Assert.Equal("map", mode.GetProperty("mode").GetString());
        Assert.False(Value(await service.Get()).GetProperty("available").GetBoolean());
        Assert.Equal(2, _gateway.Invocations.Count);
        Assert.Null(_context.Current);
    }

    [Theory]
    [InlineData("whisper-1", false, "/v1/audio/transcriptions")]
    [InlineData("gpt-audio", false, "/v1/chat/completions")]
    [InlineData("doubao", true, null)]
    public async Task SingleDispatchPinsOfferingIdentityAndTwentySecondAudio(string model, bool exchange, string? endpoint)
    {
        var route = new GatewayModelResolution
        {
            Success = true, ActualModel = model, ActualPlatformId = "platform", OfferingId = "offering",
            Protocol = "openai", IsExchange = exchange, ExchangeTransformerType = exchange ? "doubao-asr" : null
        };
        _gateway.Setup(g => g.ResolveModelAsync(Caller, ModelTypes.Asr, null, null, null, It.IsAny<CancellationToken>()))
            .ReturnsAsync(route);
        _gateway.Setup(g => g.SendRawWithResolutionAsync(It.IsAny<GatewayRawRequest>(), route, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new GatewayRawResponse { Success = true, Content = """{"text":"我想减少重复录入。"}""" });
        var response = Value(await Service().Post(new Clip(Speech(640000), "map")));
        Assert.Equal("我想减少重复录入。", response.GetProperty("text").GetString());
        Assert.Equal(2, _gateway.Invocations.Count);
        var sent = Assert.IsType<GatewayRawRequest>(_gateway.Invocations[1].Arguments[0]);
        Assert.Equal("visitor", sent.Context?.UserId);
        Assert.Equal(sent.Context?.RequestId, sent.Context?.RunId);
        Assert.Equal(Caller, sent.AppCallerCode);
        Assert.Equal(route.OfferingId, sent.RequiredOfferingId);
        Assert.Equal(route.ActualPlatformId, sent.PinnedPlatformId);
        Assert.Equal(model, sent.PinnedModelId);
        Assert.Equal(endpoint, sent.EndpointPath);
        var wave = sent.IsMultipart ? sent.MultipartFiles!["file"].Content
            : Convert.FromBase64String(exchange ? sent.RequestBody!["audio_data"]!.ToString()
                : sent.RequestBody!["messages"]![0]!["content"]![1]!["input_audio"]!["data"]!.ToString());
        Assert.Equal(640044, wave.Length);
        Assert.Equal("RIFF", System.Text.Encoding.ASCII.GetString(wave, 0, 4));
        Assert.Null(_context.Current);
    }

    [Theory]
    [InlineData("""{"text":"NO_SPEECH"}""", 400)]
    [InlineData("""{"choices":[{"message":{"content":"请提供音频"}}]}""", 400)]
    [InlineData("private diagnostic", 503)]
    public async Task RejectsSentinelsAssistantRepliesAndMalformedContent(string content, int expected)
    {
        var route = new GatewayModelResolution { Success = true, ActualModel = "gpt-audio", Protocol = "openai" };
        _gateway.Setup(g => g.ResolveModelAsync(Caller, ModelTypes.Asr, null, null, null, It.IsAny<CancellationToken>()))
            .ReturnsAsync(route);
        _gateway.Setup(g => g.SendRawWithResolutionAsync(It.IsAny<GatewayRawRequest>(), route, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new GatewayRawResponse { Success = true, Content = content });
        var result = Assert.IsAssignableFrom<ObjectResult>(await Service().Post(new Clip(Speech(), "map")));
        Assert.Equal(expected, result.StatusCode);
        Assert.DoesNotContain("private diagnostic", JsonSerializer.Serialize(result.Value));
    }
}
