using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Infrastructure.LlmGateway.Adapters;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

public sealed class OpenAIOnlyTests
{
    private const string Caller = AppCallerRegistry.Desktop.Arena.BattleChat;
    private static ModelResolutionResult Direct(string url = "https://api.openai.com/v1") => new()
    {
        Success = true, ActualModel = "future-alpha-test", ApiUrl = url, PlatformType = "openai",
        Protocol = "openai", ActualPlatformId = "test", ApiKey = "mock", SupportsFunctionCalling = true,
        SupportsThinking = true, MaxTokens = 80
    };

    [Theory]
    [InlineData("https://api.openai.com/v1/responses", true)]
    [InlineData("https://api.openai.com/v1/images/generations", true)]
    [InlineData("https://api.openai.com/v1/images/edits", true)]
    [InlineData("https://api.openai.com/v1/chat/completions", false)]
    [InlineData("https://api.openai.com:444/v1/responses", false)]
    [InlineData("https://api.openai.com.invalid/v1/responses", false)]
    [InlineData("http://api.openai.com/v1/responses", false)]
    [InlineData("https://other@api.openai.com/v1/responses", false)]
    [InlineData("https://api.openai.com/v1/responses?q=x", false)]
    [InlineData("https://example.invalid/v1/responses", false)]
    public void FinalAddressIsRechecked(string endpoint, bool expected)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post,endpoint);
        Assert.Equal(expected,OpenAIOnlyPolicy.Permits(request));
        request.Headers.Host = "example.invalid";
        Assert.False(OpenAIOnlyPolicy.Permits(request));
    }

    [Fact]
    public void NoImplicitEnablingOrPromotion()
    {
        Assert.False(OpenAIOnlyPolicy.Enabled(new ConfigurationBuilder().Build()));
        var route = Direct();
        route.RetryCandidates = [Direct("https://alt.invalid"), Direct()];
        Assert.Same(route,OpenAIOnlyPolicy.Restrict(route, Caller));
        Assert.Empty(route.RetryCandidates);
        var other = Direct("https://other.invalid");
        other.RetryCandidates = [route];
        Assert.False(OpenAIOnlyPolicy.Restrict(other, Caller).Success);
    }

    [Fact]
    public void NoSilentLossOfStrictIntentOrDuplicateBudget()
    {
        var adapter = new OpenAIResponsesAdapter();
        var request = Input();
        request["temperature"] = 0.8;
        Assert.False(adapter.TryPrepare(request, false, out _, strict: true));
        request.Remove("temperature");
        request["max_output_tokens"] = 1;
        Assert.False(adapter.TryPrepare(request, false, out _));
    }

    private static JsonObject Input() => JsonNode.Parse("""
        {"model":"future-alpha-test","messages":[{"role":"system","content":"原稿"},
        {"role":"user","content":[{"type":"text","text":"画面"},{"type":"image_url","image_url":{"url":"data:image/png;base64,QQ==","detail":"low"}}]},
        {"role":"assistant","content":null,"tool_calls":[{"type":"function","id":"c1","function":{"name":"tag","arguments":"{}"}}]},
        {"role":"tool","tool_call_id":"c1","content":"ok"}],
        "tools":[{"type":"function","function":{"name":"tag","parameters":{"type":"object","properties":{}}}}],
        "tool_choice":{"type":"function","function":{"name":"tag"}},"reasoning_effort":"high","max_completion_tokens":512,
        "response_format":{"type":"json_schema","json_schema":{"name":"stage","schema":{"type":"object"}}}}
        """)!.AsObject();

    [Fact]
    public void TranslateHistoryImagesToolChoiceAndSchemaWithoutLosingArguments()
    {
        var adapter = new OpenAIResponsesAdapter();
        var original = Input();
        Assert.True(adapter.TryPrepare(original,true,out var body));
        Assert.Contains("messages",original.ToJsonString());
        Assert.False(body.ContainsKey("messages"));
        Assert.False(body["store"]!.GetValue<bool>());
        Assert.Equal("high",(string?)body["reasoning"]!["effort"]);
        Assert.Equal("input_image",(string?)body["input"]![1]!["content"]![1]!["type"]);
        Assert.Equal("low",(string?)body["input"]![1]!["content"]![1]!["detail"]);
        Assert.Equal("c1",(string?)body["input"]![2]!["call_id"]);
        Assert.Equal("function_call_output",(string?)body["input"]![3]!["type"]);
        Assert.Equal("tag",(string?)body["tools"]![0]!["name"]);
        Assert.Equal("tag",(string?)body["tool_choice"]!["name"]);
        Assert.Equal("stage",(string?)body["text"]!["format"]!["name"]);
        Assert.Equal(512,(int)body["max_output_tokens"]!);
        Assert.False(body.ContainsKey("max_completion_tokens"));
        Assert.Null(adapter.ParseStreamChunk("""{"type":"response.function_call_arguments.delta","delta":"{"}"""));
        Assert.Null(adapter.CompletedCalls);
        var done = adapter.ParseStreamChunk("""{"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","name":"tag","arguments":"{}","call_id":"d1"}]}}""");
        Assert.Equal("tool_calls",done?.FinishReason);
        Assert.Equal("d1",(string?)adapter.CompletedCalls![0]!["id"]);
    }

    [Theory]
    [InlineData("""{"status":"incomplete","output":[]}""")]
    [InlineData("""{"status":"completed","output":[{"type":"function_call","name":"tag","arguments":"{","call_id":"x"}]}""")]
    [InlineData("""{"status":"completed","output":[{"type":"function_call","name":"other","arguments":"{}","call_id":"x"}]}""")]
    [InlineData("""{"status":"completed","output":[{"type":"message","content":[{"type":"refusal","refusal":"no"}]}]}""")]
    public void RejectTruncationAndUntrustedTools(string raw)
    {
        var adapter = new OpenAIResponsesAdapter();
        Assert.True(adapter.TryPrepare(Input(),true,out _));
        Assert.False(adapter.AcceptBuffered(raw));
        Assert.Null(adapter.CompletedCalls);
    }

    private sealed class Transport : HttpMessageHandler, IHttpClientFactory
    {
        public int Calls;
        public bool Stream;
        public bool Cut;
        public string? ClientName;
        public string? Endpoint;
        public JsonObject? Body;
        public HttpClient CreateClient(string name)
        {
            ClientName=name;
            return new HttpClient(this,disposeHandler:false);
        }
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Calls++;
            Endpoint=request.RequestUri?.AbsoluteUri;
            Body=JsonNode.Parse(await request.Content!.ReadAsStringAsync(ct))!.AsObject();
            const string done = """{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"已核验"}]}],"usage":{"input_tokens":21,"output_tokens":8,"output_tokens_details":{"reasoning_tokens":2}}}""";
            var data=Stream ? "data: {\"type\":\"response.output_text.delta\",\"delta\":\"已\"}\n\n"+
                (Cut ? "data: [DONE]\n\n" : "data: {\"type\":\"response.completed\",\"response\":"+done+"}\n\n") : Cut ? done.Replace("completed","incomplete") : done;
            return new HttpResponseMessage(HttpStatusCode.OK) { Content=new StringContent(data,Encoding.UTF8,Stream?"text/event-stream":"application/json") };
        }
    }

    [Theory]
    [InlineData(false,false)]
    [InlineData(false,true)]
    [InlineData(true,false)]
    [InlineData(true,true)]
    public async Task InternalBusinessCallsUseOneOfficialRequestAndRequireTerminalResponse(bool stream,bool cut)
    {
        var resolver = new Mock<IModelResolver>();
        resolver.Setup(x => x.ResolveAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<string?>(),
            It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<CancellationToken>())).ReturnsAsync(Direct());
        var client = new Transport{Stream=stream,Cut=cut};
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>{{"LlmGateway:OpenAIOnly","true"}}).Build();
        var gateway = new LlmGateway(resolver.Object,client,NullLogger<LlmGateway>.Instance,configuration:config);
        var request = new GatewayRequest { AppCallerCode = Caller, ModelType = ModelTypes.Chat,
            RequestBody = JsonNode.Parse("""{"messages":[{"role":"user","content":"校验"}],"max_tokens":200}""")!.AsObject() };
        if(stream)
        {
            var chunks=new List<GatewayStreamChunk>();
            await foreach(var chunk in gateway.StreamAsync(request)) chunks.Add(chunk);
            Assert.Equal(cut?GatewayChunkType.Error:GatewayChunkType.Done,chunks.Last().Type);
            if(!cut)
            {
                Assert.Equal("已核验",string.Concat(chunks.Select(c=>c.Content)));
                Assert.Equal(21,chunks.Last().TokenUsage?.InputTokens);
            }
        }
        else
        {
            var response=await gateway.SendAsync(request);
            if(cut)
            {
                Assert.False(response.Success);
                Assert.Equal("OPENAI_RESPONSES_INCOMPLETE",response.ErrorCode);
                Assert.Equal(422,response.StatusCode);
            }
            else
            {
                Assert.True(response.Success,response.ErrorMessage);
                Assert.Equal("已核验",response.Content);
                Assert.Equal(8,response.TokenUsage?.OutputTokens);
                Assert.Equal(2,response.TokenUsage?.ReasoningTokens);
            }
        }
        Assert.Equal(1,client.Calls);
        Assert.Equal("https://api.openai.com/v1/responses",client.Endpoint);
        Assert.Equal(OpenAIOnlyPolicy.ClientName,client.ClientName);
        Assert.Equal(80,(int)client.Body!["max_output_tokens"]!);
        Assert.False(client.Body.ContainsKey("max_tokens"));
        Assert.False(client.Body.ContainsKey("messages"));
    }
}
