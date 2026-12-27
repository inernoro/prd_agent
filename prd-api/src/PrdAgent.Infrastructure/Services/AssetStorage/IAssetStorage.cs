namespace PrdAgent.Infrastructure.Services.AssetStorage;

/// <summary>
/// 一次保存的结果。
///
/// <para><b>为什么要带 <paramref name="Key"/></b>：<paramref name="Url"/> 是**本站此刻**的绝对地址
/// （公网域名 + 本站前缀 + key）。把它当成附件的身份存进库，等于把「东西在哪」和
/// 「这台机器叫什么」焊死在一起——换个桶、换个公网域名、或者把库搬到另一台机器，
/// 存量地址全部指回原处（debt.platform.cross-instance-data-sync 的 DS1）。</para>
///
/// <para>key 才是不随部署变化的那一半。存下它，运行时用 <see cref="IAssetStorage.BuildUrlForKey"/>
/// 拼本站前缀，地址就跟着部署走。可空只是为了兼容存量与测试替身；
/// 真实实现必须回填，有守卫盯着。</para>
/// </summary>
public record StoredAsset(string Sha256, string Url, long SizeBytes, string Mime, string? Key = null)
{
    // 内部保存确证；未知或复用对象不得当作本次新建。生成视频仍须持有原 SHA 锁。
    [System.Text.Json.Serialization.JsonIgnore]
    public bool? CreatedNew { get; init; }
}
public record AssetReadHandle(Stream Content, string Mime, long? Length);

/// <summary>
/// 允许存储实现回收严格受约束的自服务头像单对象，不扩大通用安全删除白名单。
/// </summary>
public static class AssetStorageDeletePolicy
{
    private const string AvatarPathPrefix = "icon/backups/head/";

    /// <summary>
    /// 网页托管只允许删除一个明确归属到 32 位站点 ID 的文件对象。
    /// 目录前缀本身、路径穿越和非标准站点 ID 均拒绝，避免把“删除站点”扩大成按前缀批量删除。
    /// </summary>
    public static bool IsHostedSiteFileKey(string? key, string? configuredPrefix = null)
    {
        var normalized = StripConfiguredPrefix(key, configuredPrefix);
        if (!normalized.StartsWith("web-hosting/sites/", StringComparison.OrdinalIgnoreCase))
            return false;

        var segments = normalized.Split('/', StringSplitOptions.None);
        if (segments.Length < 4
            || !string.Equals(segments[0], "web-hosting", StringComparison.OrdinalIgnoreCase)
            || !string.Equals(segments[1], "sites", StringComparison.OrdinalIgnoreCase)
            || !System.Text.RegularExpressions.Regex.IsMatch(
                segments[2],
                "^[0-9a-f]{32}$",
                System.Text.RegularExpressions.RegexOptions.IgnoreCase
                | System.Text.RegularExpressions.RegexOptions.CultureInvariant))
        {
            return false;
        }

        return segments.Skip(3).All(segment =>
            !string.IsNullOrWhiteSpace(segment)
            && segment != "."
            && segment != ".."
            && !segment.Any(char.IsControl));
    }

    public static bool IsVersionedUserAvatarKey(string? key, string? configuredPrefix = null)
    {
        var normalized = (key ?? string.Empty).Trim().Replace('\\', '/').TrimStart('/');
        var prefix = (configuredPrefix ?? string.Empty).Trim().Replace('\\', '/').Trim('/');
        if (!string.IsNullOrWhiteSpace(prefix)
            && normalized.StartsWith(prefix + "/", StringComparison.OrdinalIgnoreCase))
        {
            normalized = normalized[(prefix.Length + 1)..];
        }

        if (!normalized.StartsWith(AvatarPathPrefix, StringComparison.OrdinalIgnoreCase)) return false;
        var fileName = normalized[AvatarPathPrefix.Length..];
        return System.Text.RegularExpressions.Regex.IsMatch(
            fileName,
            @"^u-[0-9a-f]{12}-[0-9a-f]{24}\.(png|jpg|gif|webp)$",
            System.Text.RegularExpressions.RegexOptions.IgnoreCase
            | System.Text.RegularExpressions.RegexOptions.CultureInvariant);
    }

    public static bool IsContentAddressedGeneratedVideoKey(string? key, string? configuredPrefix = null)
    {
        var normalized = (key ?? string.Empty).Trim().Replace('\\', '/').TrimStart('/');
        var prefix = (configuredPrefix ?? string.Empty).Trim().Replace('\\', '/').Trim('/');
        if (!string.IsNullOrWhiteSpace(prefix)
            && normalized.StartsWith(prefix + "/", StringComparison.OrdinalIgnoreCase))
        {
            normalized = normalized[(prefix.Length + 1)..];
        }

        return System.Text.RegularExpressions.Regex.IsMatch(
            normalized,
            @"^video-agent/video/[a-z2-7]{26}\.mp4$",
            System.Text.RegularExpressions.RegexOptions.IgnoreCase
            | System.Text.RegularExpressions.RegexOptions.CultureInvariant);
    }

    public static bool IsContentAddressedGeneratedImageKey(string? key, string? configuredPrefix = null)
    {
        var normalized = (key ?? string.Empty).Trim().Replace('\\', '/').TrimStart('/');
        var prefix = (configuredPrefix ?? string.Empty).Trim().Replace('\\', '/').Trim('/');
        if (!string.IsNullOrWhiteSpace(prefix)
            && normalized.StartsWith(prefix + "/", StringComparison.OrdinalIgnoreCase))
        {
            normalized = normalized[(prefix.Length + 1)..];
        }

        return System.Text.RegularExpressions.Regex.IsMatch(
            normalized,
            @"^visual-agent/img/[a-z2-7]{26}\.(png|jpg|jpeg|gif|webp)$",
            System.Text.RegularExpressions.RegexOptions.IgnoreCase
            | System.Text.RegularExpressions.RegexOptions.CultureInvariant);
    }

    /// <summary>
    /// 设计工作区元数据是内容寻址的系统对象，可安全回收。
    /// </summary>
    public static bool IsContentAddressedDesignWorkspaceMetadataKey(string? key, string? configuredPrefix = null)
    {
        var normalized = StripConfiguredPrefix(key, configuredPrefix);
        return System.Text.RegularExpressions.Regex.IsMatch(
            normalized,
            @"^web-hosting/meta/[a-z2-7]{26}\.json$",
            System.Text.RegularExpressions.RegexOptions.IgnoreCase
            | System.Text.RegularExpressions.RegexOptions.CultureInvariant);
    }

    /// <summary>
    /// 网页托管优化只允许回收系统生成的临时对象。站点 ID 必须是 32 位十六进制，
    /// 且路径必须落在 __chunks、__source 或 __preview 下；正式站点文件永远不命中。
    /// </summary>
    public static bool IsHostedSiteOptimizationTemporaryKey(string? key, string? configuredPrefix = null)
    {
        var normalized = StripConfiguredPrefix(key, configuredPrefix);
        if (normalized.Contains("/../", StringComparison.Ordinal)
            || normalized.EndsWith("/..", StringComparison.Ordinal)
            || normalized.Contains("/./", StringComparison.Ordinal)
            || normalized.EndsWith("/.", StringComparison.Ordinal))
            return false;

        return System.Text.RegularExpressions.Regex.IsMatch(
            normalized,
            @"^web-hosting/sites/[0-9a-f]{32}/__(chunks/[0-9]{6}\.part|source/source\.zip|preview/.+)$",
            System.Text.RegularExpressions.RegexOptions.IgnoreCase
            | System.Text.RegularExpressions.RegexOptions.CultureInvariant);
    }

    /// <summary>
    /// 知识库开放协议大文件上传只允许回收属于 32 位十六进制会话 ID 的临时分片对象；
    /// 正式知识库附件对象永远不命中此规则。
    /// </summary>
    public static bool IsDocumentStoreUploadTemporaryKey(string? key, string? configuredPrefix = null)
    {
        var normalized = StripConfiguredPrefix(key, configuredPrefix);
        if (normalized.Contains("/../", StringComparison.Ordinal)
            || normalized.EndsWith("/..", StringComparison.Ordinal)
            || normalized.Contains("/./", StringComparison.Ordinal)
            || normalized.EndsWith("/.", StringComparison.Ordinal))
            return false;

        return System.Text.RegularExpressions.Regex.IsMatch(
            normalized,
            @"^document-store/uploads/[0-9a-f]{32}/__chunks/[0-9]{6}\.part$",
            System.Text.RegularExpressions.RegexOptions.IgnoreCase
            | System.Text.RegularExpressions.RegexOptions.CultureInvariant);
    }

    private static string StripConfiguredPrefix(string? key, string? configuredPrefix)
    {
        var normalized = (key ?? string.Empty).Trim().Replace('\\', '/').TrimStart('/');
        var prefix = (configuredPrefix ?? string.Empty).Trim().Replace('\\', '/').Trim('/');
        if (!string.IsNullOrWhiteSpace(prefix)
            && normalized.StartsWith(prefix + "/", StringComparison.OrdinalIgnoreCase))
        {
            normalized = normalized[(prefix.Length + 1)..];
        }

        return normalized;
    }
}

/// <summary>
/// 暴露运行时实际选择的存储实现，供就绪检查核对环境合同。
/// 只返回提供商名称，不暴露 bucket、endpoint 或凭据。
/// </summary>
public interface IAssetStorageRuntimeInfo
{
    string ProviderName { get; }
}

/// <summary>只表示复制源对象不存在。目标写入失败、存储空间不存在或不可访问必须继续报错。</summary>
internal sealed class HostedCopySourceMissingException(Exception inner)
    : FileNotFoundException("源文件已不存在，请确认原站点的文件后重试", inner);

public interface IAssetStorage
{
    IDirectFilmStorage? DirectFilms => null;

    /// <summary>仅在临时视频能禁止匿名读取，并能签发短期直链时启用。</summary>
    bool SupportsPrivateHostedVideoPreview => false;

    /// <summary>只为独立的临时预览视频签发短期 GET 地址。不可用时禁止回退到公开 URL 或代理正文。</summary>
    Uri? SignHostedPreviewVideo(string key, DateTime sessionExpiresAt) => null;

    /// <summary>
    /// 保存 bytes 并返回稳定可访问 URL。
    /// 重要：若提供 domain/type，则会把对象存储到 {domain}/{type}/...（全小写）。
    /// fileName/extensionHint 用于决定存储 key 的扩展名 —— 这是首选来源，因为 mime 反推
    /// 扩展名（image/jpeg → jpg）对 audio/video/zip/docx 等不可靠（octet-stream 全踩坑）。
    ///   - 优先：extensionHint（如 ".m4a"）
    ///   - 次选：从 fileName 提取扩展名
    ///   - 最后：从 mime 反推（仅图片/字体/常见文档可靠）
    ///   - 兜底：".bin"（绝不再用 .png 兜底，否则 CDN 会按图片处理音视频）
    /// </summary>
    Task<StoredAsset> SaveAsync(byte[] bytes, string mime, CancellationToken ct, string? domain = null, string? type = null, string? fileName = null, string? extensionHint = null);

    // 云存储可直接上传可定位的临时文件。保留本地和自定义存储的兼容路径。
    async Task<StoredAsset> SaveFilmExportAsync(Stream file, string sha256, string fileName, CancellationToken ct)
    {
        var content = new byte[checked((int)file.Length)];
        await file.ReadExactlyAsync(content, ct);
        return await SaveAsync(content, "video/mp4", ct, "web-hosting", "video", fileName, ".mp4");
    }

    /// <summary>
    /// 在实际写入前预演 <see cref="SaveAsync"/> 将返回的精确物理 key。
    /// 需要在对象写入前持久化补偿意图的调用方使用；真实存储实现必须与 SaveAsync 共用同一套 key 规则。
    /// 不支持预演的兼容实现返回 null。
    /// </summary>
    string? TryBuildContentAddressedKey(
        byte[] bytes,
        string mime,
        string? domain = null,
        string? type = null,
        string? fileName = null,
        string? extensionHint = null) => null;

    /// <summary>
    /// 按 sha256 读取 bytes（用于本地存储或兼容旧数据）。
    /// </summary>
    Task<(byte[] bytes, string mime)?> TryReadByShaAsync(string sha256, CancellationToken ct, string? domain = null, string? type = null);

    /// <summary>
    /// 按 sha256 打开顺序读取流。用于大文件响应，避免把完整对象装入托管内存。
    /// 不支持原生流的远端实现可返回 null，由调用方使用受控 HTTP 流式代理。
    /// </summary>
    Task<AssetReadHandle?> TryOpenReadByShaAsync(
        string sha256,
        CancellationToken ct,
        string? domain = null,
        string? type = null) => Task.FromResult<AssetReadHandle?>(null);

    /// <summary>
    /// 按 sha256 删除底层对象（若实现支持）。
    /// </summary>
    Task DeleteByShaAsync(string sha256, CancellationToken ct, string? domain = null, string? type = null);

    /// <summary>
    /// 按 sha256 和 mime 类型构建公开访问 URL（不下载文件）。
    /// </summary>
    string? TryBuildUrlBySha(string sha256, string mime, string? domain = null, string? type = null);

    /// <summary>
    /// 按已保存的精确 key 打开顺序流；不支持原生流的实现返回 null。
    /// 调用者负责释放 Content，并在读取中执行自己的大小上限。
    /// </summary>
    Task<AssetReadHandle?> TryOpenReadByKeyAsync(string key, CancellationToken ct)
        => Task.FromResult<AssetReadHandle?>(null);

    /// <summary>
    /// 按 key 下载对象的原始 bytes（不存在返回 null）。
    /// </summary>
    Task<byte[]?> TryDownloadBytesAsync(string key, CancellationToken ct);

    /// <summary>
    /// 判断指定 key 的对象是否存在。
    /// </summary>
    Task<bool> ExistsAsync(string key, CancellationToken ct);

    /// <summary>
    /// 上传 bytes 到指定的自定义 key（绕过 SHA256 去重，用于站点托管等场景）。
    /// key 需包含完整路径（含 prefix），可通过 BuildSiteKey 生成。
    /// cacheControl 可选：设置对象的 Cache-Control 响应头（如 "public, max-age=3600"）。
    /// 网页托管场景配合 SiteUrl 上的 ?v={UpdatedAt} 版本指纹使用：内容不变 → URL 不变 → 命中缓存；
    /// 重新上传 → UpdatedAt 变化 → URL 变化 → 击穿缓存。
    /// </summary>
    Task UploadToKeyAsync(string key, byte[] bytes, string? contentType, CancellationToken ct, string? cacheControl = null);

    /// <summary>从当前位置顺序写入恰好 length 字节。调用方持有输入流，输入可不支持 Seek。</summary>
    Task UploadStreamToKeyAsync(string key, Stream source, long length, string contentType,
        CancellationToken ct, string? cacheControl = null) =>
        throw new NotSupportedException("当前存储不支持大文件，请联系管理员检查存储配置");

    /// <summary>在同一存储中复制视频。历史记录没有长度时传 0，由存储查询并返回长度，禁止回读整段视频。</summary>
    Task<long> CopyVideoToKeyAsync(string sourceKey, string destinationKey, long length, string contentType,
        CancellationToken ct, string? cacheControl = null) =>
        throw new NotSupportedException("当前存储不支持视频复制，请联系管理员检查存储配置");

    /// <summary>
    /// 根据 key 构建公开访问 URL。
    /// </summary>
    /// <remarks>
    /// 这里的 key 是**完整物理 key**：本实现原样使用，不会替你补上自己配置的前缀。
    /// 内容寻址对象的物理 key 由 <c>SaveAsync</c> 生成、已经含前缀，所以这个方法拼得对；
    /// 但**跨站搬来的 key 带的是源站前缀**，那种场景要用
    /// <see cref="BuildUrlForLogicalKey"/>。
    /// </remarks>
    string BuildUrlForKey(string key);

    /// <summary>
    /// 根据**不带前缀的逻辑 key**（`{domain}/{type}/{文件名}`）构建本站地址：先套本站前缀，再拼公网根。
    /// </summary>
    /// <remarks>
    /// 跨实例同步专用。搬过来的对象 key 带的是**源站**前缀，两站前缀不一致时，
    /// 拿它直接走 <see cref="BuildUrlForKey"/> 会拼出 `{本站根}/{源站前缀}/...`——
    /// 一个谁家都不是的路径（DS31）。调用方先把 key 剥成逻辑 key，前缀交给本方法套。
    ///
    /// 默认实现等同 <see cref="BuildUrlForKey"/>：没有前缀概念的实现（本地磁盘）本就一致，
    /// 测试替身也不必为此改签名。真正带前缀的实现（R2 / COS）必须覆写。
    /// </remarks>
    string BuildUrlForLogicalKey(string logicalKey) => BuildUrlForKey(logicalKey);

    /// <summary>
    /// 删除指定 key 的对象。
    /// </summary>
    Task DeleteByKeyAsync(string key, CancellationToken ct);

    /// <summary>
    /// 构建站点托管文件的 COS key（含 prefix），格式：{prefix}/web-hosting/sites/{siteId}/{filePath}
    /// </summary>
    string BuildSiteKey(string siteId, string filePath);

    /// <summary>
    /// 构建带当前存储前缀的作用域对象 Key（如 {prefix}/document-store/uploads/{sessionId}/...）。
    /// </summary>
    string BuildScopedKey(string logicalRelativePath)
    {
        var rel = (logicalRelativePath ?? string.Empty).Trim().Replace('\\', '/').TrimStart('/');
        if (string.IsNullOrWhiteSpace(rel))
            throw new ArgumentException("logicalRelativePath empty", nameof(logicalRelativePath));
        return rel;
    }
}
