using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Extensions;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Controllers.Api.OfficialSkills;

public partial class OfficialSkillsController
{
    private const string MapAgentKey = "map-agent";
    private const string MapAgentInstallerPath = "scripts/skill_manager.py";
    private static readonly Regex PairingCodePattern = new("^[A-Za-z0-9_-]{43}$", RegexOptions.Compiled);
    private static readonly Regex SafeVoicePattern = new(@"^[\p{L}\p{N}_.\-\s]{1,48}$", RegexOptions.Compiled);

    // 接入短口令、安装包和 MCP 指引都读这一份技能正文，不在前端复写连接协议。
    // 不传参数时返回技能原文一字不差（保持与安装包和校验摘要完全一致）；
    // 传入 ?code=<43位一次性配对码> 或 ?task=tts|doc|video 时，在文首注入本次参数化执行块。
    [AllowAnonymous]
    [HttpGet("map-agent/SKILL.md")]
    public IActionResult MapAgentGuide(
        [FromQuery] string? code = null,
        [FromQuery] string? task = null,
        [FromQuery] string? voice = null)
    {
        var guide = OfficialSkillCatalog.Find(MapAgentKey)?.Files.SingleOrDefault(file => file.Path == "SKILL.md");
        if (guide == null) return NotFound();
        Response.Headers.CacheControl = "no-store";
        Response.Headers["Referrer-Policy"] = "no-referrer";

        var trimmedCode = code?.Trim();
        var trimmedTask = task?.Trim().ToLowerInvariant();
        if (string.IsNullOrEmpty(trimmedCode) && string.IsNullOrEmpty(trimmedTask))
            return Content(guide.Content, "text/markdown; charset=utf-8");

        var baseUrl = Request.ResolveExternalBaseUrl().TrimEnd('/');
        var prefix = new StringBuilder();

        if (!string.IsNullOrEmpty(trimmedCode))
        {
            if (PairingCodePattern.IsMatch(trimmedCode))
            {
                prefix.AppendLine("## 本次一次性接入任务（已附配对参数）");
                prefix.AppendLine();
                prefix.AppendLine($"- **实例地址**：`{baseUrl}`");
                prefix.AppendLine($"- **MCP 服务地址**：`{baseUrl}/api/mcp`（Streamable HTTP，服务名建议 `map`）");
                prefix.AppendLine($"- **一次性配对兑换**：向 `{baseUrl}/api/mcp/pair` 发送一次禁止重定向的 `POST` 请求，`Content-Type: application/json`，请求体为 `{{\"code\":\"{trimmedCode}\"}}`（48 小时内有效，单次消费；超期未接入则客户端条目自动销毁）。");
                prefix.AppendLine("- **自动识别当前宿主并一步写入私有配置（只配置当前宿主，不扫描其他客户端目录，不翻找历史会话）**：");
                prefix.AppendLine("  - **Antigravity**：写入 `~/.gemini/config/mcp_config.json` 的 `mcpServers.map`（`serverUrl` + `headers.Authorization`）。");
                prefix.AppendLine("  - **Cursor**：写入 `~/.cursor/mcp.json` 的 `mcpServers.map`（`url` + `headers.Authorization`）。");
                prefix.AppendLine("  - **Codex**：写入 `~/.codex/config.toml` 的 `[mcp_servers.map]`（`url` + `http_headers` 或宿主机密变量）。");
                prefix.AppendLine("  - **Claude Code**：写入本机私有范围 MCP 配置（`type: \"http\"`, `url`, `headers.Authorization`）。");
                prefix.AppendLine("  - **WorkBuddy**：写入 `mcpServers.map`（`type: \"streamableHttp\"`, `url`, `headers.Authorization`）。");
                prefix.AppendLine("- **安全要求**：在内存中提取 `data.apiKey` 并直接写入本机私有配置，禁止把配对码或密钥打印到对话、日志、项目文件或命令行历史。");
                prefix.AppendLine("- **自检**：重载宿主连接后执行 `tools/list` 与一次只读工具调用（如 `map_market_list_tags` 或 `map_speech_capabilities`），向用户简洁汇报连接结果与可用工具数。");
                prefix.AppendLine();
                prefix.AppendLine("---");
                prefix.AppendLine();
            }
            else
            {
                prefix.AppendLine("## 配对码格式无效");
                prefix.AppendLine();
                prefix.AppendLine("当前链接附带的 `code` 参数格式无效。请提醒用户返回 MAP「智能体接入台」重新点击「复制接入指令」。");
                prefix.AppendLine();
                prefix.AppendLine("---");
                prefix.AppendLine();
            }
        }

        if (trimmedTask is "tts" or "doc" or "video")
        {
            var safeVoice = !string.IsNullOrWhiteSpace(voice) && SafeVoicePattern.IsMatch(voice.Trim())
                ? voice.Trim()
                : null;
            var taskTitle = trimmedTask switch
            {
                "tts" => "文字转语音配音",
                "doc" => "文档与文章朗读配音",
                "video" => "视频旁白解说配音",
                _ => "语音配音",
            };
            var taskHint = trimmedTask switch
            {
                "tts" => "将用户发来的原文逐字合成为语音，不要擅自改写正文。",
                "doc" => "读取用户指定的文档或知识库正文，保留信息准确性并直接合成为自然流畅的语音。",
                "video" => "结合用户提供的视频脚本、分镜或字幕逐段准备口播稿并合成为清晰自然的旁白音频。",
                _ => "将用户提供的内容合成为语音。",
            };
            prefix.AppendLine($"## 本次语音配音快捷任务：{taskTitle}");
            prefix.AppendLine();
            prefix.AppendLine($"- **任务目标**：{taskHint}");
            if (safeVoice != null)
                prefix.AppendLine($"- **指定音色**：优先使用 `{safeVoice}`（可直接传 `voiceId: \"{safeVoice}\"`，或先调 `map_speech_capabilities` 核对精确音色 ID 与 `profileId`）。");
            else
                prefix.AppendLine("- **音色选择**：用户未指定音色时可直接调用 `map_speech_generate` 使用环境默认音色；若用户点了具体音色名（如「湾湾小何」「渊博小叔」），可直接传 `voiceId` 或用 `map_speech_capabilities` 搜索。");
            prefix.AppendLine("- **执行步骤**：");
            prefix.AppendLine("  1. 确认当前已连接 MAP MCP（若未连接，引导用户在 MAP「智能体接入台」点击「复制接入指令」发给你）。");
            prefix.AppendLine("  2. 调用 `map_speech_generate` 提交合成，携带唯一 `clientRequestId`，拿到 `runId`。");
            prefix.AppendLine("  3. 轮询 `map_speech_get_run` 直到 `finished=true`，将音频下载方式与 MAP 音频链接交给用户；如用户需要本地音频文件，携带当前 Bearer 凭据下载 `audioUrl` 并保存到用户指定位置。");
            prefix.AppendLine();
            prefix.AppendLine("---");
            prefix.AppendLine();
        }

        return Content(prefix.ToString() + guide.Content, "text/markdown; charset=utf-8");
    }

    /// <summary>匿名分发契约：浏览器不能推断本机已装版本，安装器据此检查、验证和更新。</summary>
    [AllowAnonymous]
    [HttpGet("map-agent/manifest")]
    public IActionResult MapAgentManifest()
    {
        var entry = OfficialSkillCatalog.Find(MapAgentKey);
        if (entry == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "MAP 配套技能尚未发布"));

        var baseUrl = Request.ResolveExternalBaseUrl().TrimEnd('/');
        var prefix = $"{baseUrl}/api/official-skills/{MapAgentKey}";
        var bytes = PackMapAgent(entry);
        var installer = entry.Files.Single(f => f.Path == MapAgentInstallerPath);
        Response.Headers.CacheControl = "no-store";
        return Ok(ApiResponse<object>.Ok(new
        {
            key = entry.Key,
            version = entry.Version,
            title = entry.Title,
            description = entry.Description,
            sha256 = Digest(bytes),
            downloadUrl = $"{prefix}/download",
            workBuddyDownloadUrl = $"{prefix}/download?client=workbuddy",
            workBuddySha256 = Digest(PackMapAgent(entry, workBuddy: true)),
            guideUrl = $"{prefix}/SKILL.md",
            manifestUrl = $"{prefix}/manifest",
            installerUrl = $"{prefix}/installer",
            installerSha256 = Digest(Encoding.UTF8.GetBytes(installer.Content)),
            supportedHosts = new[] { ".agents/skills", ".claude/skills" },
            workBuddyInstall = "download-import",
            files = entry.Files.OrderBy(f => f.Path, StringComparer.Ordinal).Select(f => new
            {
                path = f.Path,
                sha256 = Digest(Encoding.UTF8.GetBytes(f.Content)),
            }),
        }));
    }

    /// <summary>安装、检查和更新共用同一脚本，正文仍来自技能目录的唯一源。</summary>
    [AllowAnonymous]
    [HttpGet("map-agent/installer")]
    public IActionResult MapAgentInstaller()
    {
        var installer = OfficialSkillCatalog.Find(MapAgentKey)?.Files
            .SingleOrDefault(f => f.Path == MapAgentInstallerPath);
        if (installer == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "MAP 技能安装器尚未发布"));
        Response.Headers.CacheControl = "no-store";
        return File(Encoding.UTF8.GetBytes(installer.Content), "text/x-python; charset=utf-8", "map-agent-installer.py");
    }

    // 固定元数据与排序，使 manifest 摘要和下一次 download 的实际 ZIP 字节一致。
    private static byte[] PackMapAgent(OfficialSkillCatalog.SkillEntry entry, bool workBuddy = false)
    {
        using var output = new MemoryStream();
        using (var zip = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
        {
            foreach (var file in entry.Files.OrderBy(f => f.Path, StringComparer.Ordinal))
            {
                var item = zip.CreateEntry($"{entry.Key}/{file.Path}", CompressionLevel.Optimal);
                item.LastWriteTime = new DateTimeOffset(2000, 1, 1, 0, 0, 0, TimeSpan.Zero);
                using var stream = item.Open();
                var content = workBuddy && file.Path == "SKILL.md" ? WorkBuddySkillMd(entry, file.Content) : file.Content;
                var bytes = Encoding.UTF8.GetBytes(content);
                stream.Write(bytes);
            }
        }
        return output.ToArray();
    }

    private static string Digest(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

    // WorkBuddy 市场要求的展示字段只在交付适配层补齐；两种包共用同一段技能正文。
    private static string WorkBuddySkillMd(OfficialSkillCatalog.SkillEntry entry, string skillMd)
    {
        var metadata = entry.Files.Single(f => f.Path == "workbuddy.metadata.json");
        var fields = JsonSerializer.Deserialize<Dictionary<string, string>>(metadata.Content)!;
        fields["version"] = entry.Version ?? "1.0.0";
        var end = skillMd.IndexOf("\n---", 3, StringComparison.Ordinal);
        if (!skillMd.StartsWith("---\n", StringComparison.Ordinal) || end < 0)
            throw new InvalidOperationException("MAP 技能头部格式无效");
        var header = string.Join("\n", fields.Select(pair => $"{pair.Key}: {JsonSerializer.Serialize(pair.Value)}"));
        return skillMd.Insert(end, "\n" + header);
    }
}
