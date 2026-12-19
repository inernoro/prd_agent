using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Extensions;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>可选的会场本地听写。只接收单声道 16 kHz PCM，不上传到第三方或创建文档。</summary>
[ApiController]
[Authorize]
[AdminController("emergence-agent", AdminPermissionCatalog.EmergenceAgentUse)]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
[Route("api/emergence/live/dictation")]
public sealed class LiveDictationController(IConfiguration config) : ControllerBase
{
    private static readonly HttpClient Client = new(new SocketsHttpHandler
    {
        AllowAutoRedirect = false, UseProxy = false, UseCookies = false, MaxConnectionsPerServer = 6
    }) { Timeout = TimeSpan.FromSeconds(35) };
    private string Key => config["LiveDictation:Key"] ?? "";
    private bool Configured => Key.Length >= 32 && int.TryParse(config["LiveDictation:Port"], out int port) && port is >= 1024 and <= 65535;
    [HttpGet]
    public IActionResult Mode() => Ok(ApiResponse<object>.Ok(new { available = Configured }));

    public sealed record Clip(byte[]? Pcm);
    [HttpPost]
    [RequestSizeLimit(1000000)]
    public async Task<IActionResult> Dictate([FromBody] Clip body, CancellationToken ct)
    {
        if (!Configured) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "本次会场未启用本地听写。"));
        if (body.Pcm == null || body.Pcm.Length is < 6400 or > 704000 || body.Pcm.Length % 2 != 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请用二十秒以内的一句话说明想法。"));
        var port = int.Parse(config["LiveDictation:Port"]!);
        using var request = new HttpRequestMessage(HttpMethod.Post, $"http://127.0.0.1:{port}/dictate");
        request.Headers.Add("X-Live-Dictation", Key);
        request.Content = new ByteArrayContent(body.Pcm);
        try
        {
            using var response = await Client.SendAsync(request, ct);
            if (response.IsSuccessStatusCode)
            {
                var words = (await response.Content.ReadAsStringAsync(ct)).Trim();
                if (words.Length is > 0 and <= 1000) return Ok(ApiResponse<object>.Ok(new { text = words }));
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "没听清这句话，可以重说或手动输入。"));
            }
        }
        catch (Exception e) when (!ct.IsCancellationRequested && e is HttpRequestException or TaskCanceledException) { }
        return StatusCode(503, ApiResponse<object>.Fail("LIVE_SPEECH_BUSY", "听写暂时无法使用，原来的输入已保留。可以手动填写。"));
    }
}
