using System.Linq;
using System.Net.Http;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services;

/// <summary>
/// 把 CDS 验收中心的验收报告导入 MAP 知识库（DocumentStore）。
///
/// 设计要点（用户 2026-06-25 定调「鉴权一次搞定，不要反复握手」）：
/// - **复用已有的全局 key**：直接拿 MAP「系统互联」里已授权的 CDS 连接（InfraConnection，
///   Partner=="cds"）的 PartnerBaseUrl + 解密后的长效令牌，作为 `X-AI-Access-Key` 调 CDS。
///   不走 peer-sync 配对码/HMAC 握手，一把全局 key 走到底；也支持显式传 baseUrl+key（测试用）。
/// - **走现成协议**：CDS 已有 `GET /api/reports?updatedSince=&projectId=`（列表，带 projectSlug/
///   verdict/updatedAt）+ `GET /api/reports/:id/raw`（正文），都接受全局 key。无需新协议。
/// - **增量 + 可重跑**：以目标库的 PeerSyncLastAt 作水位，`updatedSince` 只取更新过的；正文 SHA256
///   未变则跳过。反复调用只增量同步，零重复鉴权。
/// </summary>
public class CdsReportImportService
{
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web);

    private readonly MongoDbContext _db;
    private readonly IInfraConnectionService _infra;
    private readonly IDocumentService _documentService;
    private readonly DocumentStoreAssetNormalizer _assetNormalizer;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly ILogger<CdsReportImportService> _logger;

    public CdsReportImportService(
        MongoDbContext db,
        IInfraConnectionService infra,
        IDocumentService documentService,
        DocumentStoreAssetNormalizer assetNormalizer,
        IHttpClientFactory httpClientFactory,
        ILogger<CdsReportImportService> logger)
    {
        _db = db;
        _infra = infra;
        _documentService = documentService;
        _assetNormalizer = assetNormalizer;
        _httpClientFactory = httpClientFactory;
        _logger = logger;
    }

    public async Task<CdsReportImportResult> ImportAsync(string userId, CdsReportImportOptions opts, CancellationToken ct)
    {
        var (baseUrl, key) = await ResolveCdsCredentialsAsync(opts, ct);

        // 1) find-or-create 目标库（AppKey=cds-reports，每个用户一份「CDS 验收报告」镜像库）
        var store = await ResolveStoreAsync(userId, opts.StoreId, ct);

        // 增量水位只对「默认全量镜像」语义成立：无 projectId 过滤 + 与上次同一个 CDS 源。
        // 共享的 PeerSyncLastAt 是「上次拉全量到哪」的游标；一旦过滤（指定 projectId）或换了
        // CDS 源，复用它会让 updatedSince 把另一作用域里更早更新的报告永久跳过 —— 例如先导项目 A
        // 把游标戳到 now，再导项目 B 时 B 的旧报告 updatedAt < now 就被漏掉（Codex P2）。
        // 故过滤/换源导入一律全量扫描，靠正文 contentHash 去重保证幂等，且**不回写**共享水位。
        //
        // **库级来源与水位只归「默认全量镜像」那一路管。** 带过滤的导入（指定项目 / 指定报告）
        // 一律不碰它们。不这么划的话会出现一种每小时自己跟自己打架的状态：库里有 A、B 两台
        // CDS 的报告时，每小时的定点刷新一份接一份地把库级来源改成自己那台，下一份进来一看
        // 「换源了」就把水位清一次——两台交替，水位每小时被清掉，而它同时还是跨库同步的
        // 「上次同步时间」（Codex review P2）。条目自己记着来源之后，库级那个字段对定点刷新
        // 本来也没用了。
        var isTargetedImport =
            !string.IsNullOrWhiteSpace(opts.ProjectId) || !string.IsNullOrWhiteSpace(opts.ReportId);
        var sourceChanged = !isTargetedImport
            && CdsReportSyncTargets.SourceChanged(store.CdsReportSourceBaseUrl, baseUrl);
        var isDefaultScopeImport = !isTargetedImport && !sourceChanged;
        var useIncrementalCursor = isDefaultScopeImport && !opts.Full;

        // 2) 列表（增量水位 = 库的 PeerSyncLastAt，仅默认全量镜像启用）
        var listUrl = $"{baseUrl}/api/reports";
        var query = new List<string>();
        if (!string.IsNullOrWhiteSpace(opts.ProjectId))
            query.Add("projectId=" + Uri.EscapeDataString(opts.ProjectId!));
        if (!string.IsNullOrWhiteSpace(opts.ReportId))
            query.Add("reportId=" + Uri.EscapeDataString(opts.ReportId!));
        if (useIncrementalCursor && store.PeerSyncLastAt.HasValue)
            query.Add("updatedSince=" + Uri.EscapeDataString(store.PeerSyncLastAt.Value.ToUniversalTime().ToString("o")));
        if (query.Count > 0) listUrl += "?" + string.Join("&", query);

        var client = _httpClientFactory.CreateClient();
        client.Timeout = TimeSpan.FromSeconds(60);

        List<CdsReportListItem> reports;
        using (var req = new HttpRequestMessage(HttpMethod.Get, listUrl))
        {
            req.Headers.Add("X-AI-Access-Key", key);
            using var resp = await client.SendAsync(req, ct);
            if (!resp.IsSuccessStatusCode)
                throw new InvalidOperationException($"CDS 报告列表接口返回 {(int)resp.StatusCode}");
            var parsed = await resp.Content.ReadFromJsonAsync<CdsReportListResponse>(JsonOpts, ct);
            reports = parsed?.Reports ?? new List<CdsReportListItem>();
        }

        var result = new CdsReportImportResult
        {
            StoreId = store.Id,
            StoreName = store.Name,
            CdsBaseUrl = baseUrl,
            Total = reports.Count,
        };
        var watermark = store.PeerSyncLastAt ?? DateTime.MinValue;

        // 3) 逐条拉正文 + 增量 upsert
        foreach (var r in reports)
        {
            ct.ThrowIfCancellationRequested();
            if (string.IsNullOrWhiteSpace(r.Id)) { result.Failed++; continue; }
            try
            {
                var rawUrl = $"{baseUrl}/api/reports/{Uri.EscapeDataString(r.Id)}/raw";
                string content;
                using (var rreq = new HttpRequestMessage(HttpMethod.Get, rawUrl))
                {
                    rreq.Headers.Add("X-AI-Access-Key", key);
                    using var rresp = await client.SendAsync(rreq, ct);
                    if (!rresp.IsSuccessStatusCode)
                    {
                        result.Failed++;
                        result.Messages.Add($"{r.Title}: 正文 {(int)rresp.StatusCode}");
                        continue;
                    }
                    content = await rresp.Content.ReadAsStringAsync(ct);
                }

                var hash = Sha256Hex(content.Replace("\r\n", "\n"));
                var existing = await FindExistingEntryAsync(store.Id, r.Id, baseUrl, ct);
                if (existing != null && existing.ContentHash == hash)
                {
                    // 正文未变，但元数据（verdict/title/projectSlug/updatedAt）可能改了——CDS 列表正是因
                    // updatedAt 变化才增量返回它。若整条跳过又推进水位，MAP 镜像会永久保留旧标题/标签/
                    // 元数据（Codex P2）。故只跳过昂贵的正文解析+资产归一化，仍轻量同步元数据/标签。
                    var (mTitle, mTags, mMeta) = BuildEntryMeta(r, baseUrl);
                    var metaChanged = existing.Title != mTitle
                        || !(existing.Tags ?? new List<string>()).SequenceEqual(mTags)
                        || !MetadataEquals(existing.Metadata, mMeta);
                    if (metaChanged)
                    {
                        await _db.DocumentEntries.UpdateOneAsync(
                            e => e.Id == existing.Id,
                            Builders<DocumentEntry>.Update
                                .Set(e => e.Title, mTitle)
                                .Set(e => e.Tags, mTags)
                                .Set(e => e.Metadata, mMeta)
                                .Set(e => e.UpdatedBy, userId)
                                .Set(e => e.LastChangedAt, DateTime.UtcNow)
                                .Set(e => e.UpdatedAt, DateTime.UtcNow),
                            cancellationToken: ct);
                        result.Updated++;
                    }
                    else
                    {
                        result.Skipped++;
                    }
                    TrackWatermark(r, ref watermark);
                    continue;
                }

                // CDS 报告是自包含 HTML（内联 base64 图片）。MAP 知识库正文禁止 data:image
                // （DocumentStoreAssetNormalizer 会硬拒，避免分享页破图）。故先归一化：把 base64 抽出 →
                // 存进统一资产库 IAssetStorage（SHA256 去重）→ 正文改写成正式 HTTPS 图链。
                // 与 PUT /entries/{id}/content 同一条归一化路径，导入不再绕过它。
                string storeContent;
                try
                {
                    var norm = await _assetNormalizer.NormalizeAsync(
                        content, null, new DocumentStoreAssetNormalizationOptions("prd-agent"), ct);
                    storeContent = norm.Content;
                }
                catch (Exception nex)
                {
                    result.Failed++;
                    result.Messages.Add($"{r.Title}: 图片归一化失败 {nex.Message}");
                    _logger.LogWarning(nex, "[cds-report-import] 资产归一化失败 reportId={ReportId}", r.Id);
                    continue;
                }

                // 正文按内容寻址存进 ParsedPrd（与上传/导入同一渲染路径；已无 data:image）
                var (entryTitle, tags, metadata) = BuildEntryMeta(r, baseUrl);
                var parsedDoc = await _documentService.ParseAsync(storeContent);
                parsedDoc.Title = entryTitle;
                await _documentService.SaveAsync(parsedDoc);

                var contentIndex = storeContent.Length > 2000 ? storeContent[..2000] : storeContent;
                // 归一化后正文的字节数 —— document-store API 与 peer-sync 导出都读 FileSize，
                // 不设会让导入的报告显示/同步成 0 字节空条目（Codex P2）。
                var fileSize = (long)Encoding.UTF8.GetByteCount(storeContent);

                if (existing == null)
                {
                    var entry = new DocumentEntry
                    {
                        StoreId = store.Id,
                        Title = parsedDoc.Title,
                        DocumentId = parsedDoc.Id,
                        SourceType = DocumentSourceType.Import,
                        ContentType = string.Equals(r.Format, "html", StringComparison.OrdinalIgnoreCase) ? "text/html" : "text/markdown",
                        ContentIndex = contentIndex,
                        ContentHash = hash,
                        FileSize = fileSize,
                        SourceUrl = rawUrl,
                        Tags = tags,
                        Metadata = metadata,
                        CreatedBy = userId,
                        UpdatedBy = userId,
                        LastChangedAt = DateTime.UtcNow,
                    };
                    await _db.DocumentEntries.InsertOneAsync(entry, cancellationToken: ct);
                    await _db.DocumentStores.UpdateOneAsync(
                        s => s.Id == store.Id,
                        Builders<DocumentStore>.Update.Inc(s => s.DocumentCount, 1).Set(s => s.UpdatedAt, DateTime.UtcNow),
                        cancellationToken: ct);
                    result.Imported++;
                }
                else
                {
                    await _db.DocumentEntries.UpdateOneAsync(
                        e => e.Id == existing.Id,
                        Builders<DocumentEntry>.Update
                            .Set(e => e.DocumentId, parsedDoc.Id)
                            .Set(e => e.Title, parsedDoc.Title)
                            .Set(e => e.ContentIndex, contentIndex)
                            .Set(e => e.ContentHash, hash)
                            .Set(e => e.FileSize, fileSize)
                            .Set(e => e.Tags, tags)
                            .Set(e => e.Metadata, metadata)
                            .Set(e => e.UpdatedBy, userId)
                            .Set(e => e.LastChangedAt, DateTime.UtcNow)
                            .Set(e => e.UpdatedAt, DateTime.UtcNow),
                        cancellationToken: ct);
                    result.Updated++;
                }
                TrackWatermark(r, ref watermark);
            }
            catch (Exception ex)
            {
                result.Failed++;
                result.Messages.Add($"{r.Title}: {ex.Message}");
                _logger.LogWarning(ex, "[cds-report-import] 导入报告失败 reportId={ReportId}", r.Id);
            }
        }

        // 4) 落同步摘要（下次只增量）
        var updates = new List<UpdateDefinition<DocumentStore>>();

        // **真的改了东西才动库的「最后修改时间」。** 知识库列表按这个字段倒序排，
        // 所以无条件更新它意味着：每小时那一轮跑完，CDS 镜像库就被顶到列表最前面，
        // 哪怕这轮一份都没变、甚至一份都没刷到。用户手改过的库反而被挤下去
        //（Codex review P2）。「我今天动过哪些库」是这个字段唯一的用途，
        // 后台任务空跑一轮不算「动过」。
        if (result.Imported > 0 || result.Updated > 0)
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.UpdatedAt, DateTime.UtcNow));
        if (!isTargetedImport)
        {
            // 记下这次全量镜像是从哪个 CDS 拉的，给「换没换源」判据和水位配对用。
            // **单独一个字段，不复用 PeerSyncNodeBaseUrl**——那个归跨库同步所有，
            // 同一个库走过 peer-sync 后它会变成对端 MAP 的地址（Codex review P2）。
            //
            // **定点刷新不写它。** 每份报告的来源记在条目上，库级那个字段对定点刷新没有意义；
            // 写了反而有害：库里有两台 CDS 的报告时，每小时的定点刷新会一份接一份地把它改成
            // 自己那台，下一份进来一看「换源了」就清一次水位——两台交替，水位每小时被清掉
            //（Codex review P2）。
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.CdsReportSourceBaseUrl, baseUrl));
        }
        // 那四个 PeerSync* 展示字段归**跨库同步**所有，导入只是顺带把它们改写成「CDS 验收中心」。
        // 人手动点一次导入时这么干还说得过去（是他刚做的事）；改成每小时自动跑之后就不行了：
        // 一个既走 peer-sync 又存过 CDS 报告的库，其真正的对端同步状态会被每小时覆盖一次，
        // 用户再也看不到对端同步到底成没成（Codex review P2）。所以自动刷新不碰它们。
        if (!opts.SkipPeerSyncDisplayFields)
        {
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.PeerSyncStatus, "idle"));
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.PeerSyncNodeName, "CDS 验收中心"));
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.PeerSyncNodeBaseUrl, baseUrl));
            updates.Add(Builders<DocumentStore>.Update.Set(
                s => s.PeerSyncLastResult,
                $"导入 {result.Imported} 新 / {result.Updated} 更新 / {result.Skipped} 跳过 / {result.Failed} 失败"));
        }
        // 只有默认全量镜像才回写增量游标 PeerSyncLastAt；过滤/换源导入若回写，会污染默认镜像的
        // updatedSince 游标，使另一作用域的旧报告被永久跳过（Codex P2）。
        //
        // 且**仅当本轮零失败**才推进水位：若某条报告正文拉取/资产归一化失败（result.Failed>0），
        // 推进水位会把这条失败报告的 updatedAt 甩到游标之前，下次增量 updatedSince 永久排除它，
        // 一次瞬时失败变成知识库永久缺条（Codex P2）。失败时保留旧水位，下次从原游标重列、靠
        // contentHash 去重幂等重试失败项，全部成功后再推进。
        if (isDefaultScopeImport && result.Failed == 0)
        {
            var newWatermark = watermark > DateTime.MinValue ? watermark : DateTime.UtcNow;
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.PeerSyncLastAt, newWatermark));
        }
        else if (sourceChanged)
        {
            // **换源就必须把旧水位一起作废。** 下面那行无条件把来源改成了新的 baseUrl，
            // 而水位是跟着源走的状态——留着它，库上就成了「源 = B、水位 = A 的游标」这种
            // 看起来完全合法、实际对不上的组合。每小时的自动同步照着它拉，会拿 A 的游标去
            // 列 B 的报告，**B 上更新时间早于该游标的报告被永久跳过**，一次报错都没有
            // （Codex review P1）。清掉之后下一次全量导入从头扫一遍，自己建一条属于 B 的水位。
            updates.Add(Builders<DocumentStore>.Update.Set(s => s.PeerSyncLastAt, (DateTime?)null));
        }
        // 一份没变、也没换源、还不写展示字段的那一轮，updates 会是空的——
        // 空 Combine 会拼出一条没有操作符的更新，Mongo 直接报错。没什么要写就别写。
        if (updates.Count > 0)
        {
            await _db.DocumentStores.UpdateOneAsync(
                s => s.Id == store.Id,
                Builders<DocumentStore>.Update.Combine(updates),
                cancellationToken: ct);
        }

        _logger.LogInformation(
            "[cds-report-import] 完成 store={StoreId} total={Total} imported={Imported} updated={Updated} skipped={Skipped} failed={Failed}",
            store.Id, result.Total, result.Imported, result.Updated, result.Skipped, result.Failed);
        return result;
    }

    /// <summary>
    /// 库里已经镜像着的**同一份**报告是哪一条。
    ///
    /// 同一份 = 同一个库 + 同一个报告 id + **同一台 CDS**。少了最后一项就是本轮 P1：
    /// 报告 id 在不同 CDS 上可以重名，只按 (库, 报告id) 认领，会让从 CDS-B 拉回来的正文
    /// 直接盖掉那条来自 CDS-A 的条目——A 的那一份就此消失，没有任何报错
    ///（Codex review P1）。调度那一侧已经按 (报告id, 来源) 排目标了，认领这一侧必须用同一个身份，
    /// 否则等于「排了两份、写成一份」。
    ///
    /// 老条目（本改动之前存进来的）没记来源，认领它并在写回时盖上来源；不认领的话，
    /// 每小时会给同一份报告新插一条，一份变两份。
    /// </summary>
    private async Task<DocumentEntry?> FindExistingEntryAsync(
        string storeId, string reportId, string baseUrl, CancellationToken ct)
    {
        var f = Builders<DocumentEntry>.Filter;
        var sameReport = f.And(
            f.Eq(e => e.StoreId, storeId),
            f.Eq("Metadata.cdsReportId", reportId));

        var sameSource = await _db.DocumentEntries
            .Find(f.And(sameReport, f.Eq("Metadata.cdsSourceBaseUrl", baseUrl)))
            .FirstOrDefaultAsync(ct);
        if (sameSource != null) return sameSource;

        return await _db.DocumentEntries
            .Find(f.And(sameReport, f.Or(
                f.Exists("Metadata.cdsSourceBaseUrl", false),
                f.Eq("Metadata.cdsSourceBaseUrl", BsonNull.Value),
                f.Eq("Metadata.cdsSourceBaseUrl", string.Empty))))
            .FirstOrDefaultAsync(ct);
    }

    private async Task<(string baseUrl, string key)> ResolveCdsCredentialsAsync(CdsReportImportOptions opts, CancellationToken ct)
    {
        // 显式传入（测试 / 无连接时）优先
        if (!string.IsNullOrWhiteSpace(opts.CdsBaseUrl) && !string.IsNullOrWhiteSpace(opts.CdsAccessKey))
            return (opts.CdsBaseUrl!.TrimEnd('/'), opts.CdsAccessKey!);

        if (_db.PreviewBinding != null)
            throw new InvalidOperationException("此预览只授权了工作区执行，不含报告读取权限");

        // 复用「系统互联」已授权的 CDS 全局连接
        InfraConnection? conn;
        if (!string.IsNullOrWhiteSpace(opts.ConnectionId))
            conn = await _infra.GetRawAsync(opts.ConnectionId!, ct);
        else if (!string.IsNullOrWhiteSpace(opts.SourceBaseUrl))
        {
            var normalizedSource = opts.SourceBaseUrl.TrimEnd('/');
            var candidates = await _db.InfraConnections
                .Find(c => c.Partner == "cds" && c.Status == "active")
                .SortByDescending(c => c.UpdatedAt)
                .ToListAsync(ct);
            conn = candidates.FirstOrDefault(c =>
                string.Equals(c.PartnerBaseUrl?.TrimEnd('/'), normalizedSource, StringComparison.OrdinalIgnoreCase));
            // 地址对不上，不代表那台 CDS 没了——**重新授权时地址本来就可能变**
            //（`InfraAgentSessionService.FindActiveReplacementConnectionAsync` 那段注释举的例子就是
            // 从带子域的地址换成裸域）。仓库里既有的「同一台 CDS」判据是 partner + projectId，
            // 不是地址；照搬它，别让一次重新授权把所有条目永久判成孤儿（Codex review P2）。
            //
            // 老地址仍然认得出**那条旧连接记录**（重新授权把它置为 revoked，不删），
            // 从它身上取 projectId 就够了。导入成功后条目上的来源会被改写成新地址，自愈一次即可。
            conn ??= await FindReauthorizedConnectionAsync(normalizedSource, ct);
            if (conn == null)
                throw new InvalidOperationException(
                    "这份报告记着的那台 CDS，在「系统互联」里已经没有对应的已授权连接了。"
                    + "请重新授权那台 CDS，或在 CDS 报告页重新保存一次这份报告以更新来源。");
        }
        else
        {
            var candidates = await _db.InfraConnections
                .Find(c => c.Partner == "cds" && c.Status == "active")
                .SortByDescending(c => c.UpdatedAt)
                .ToListAsync(ct);
            // 没记来源时，「挑最近更新的那条」在只有一条连接时是确定的，在有两条时就是猜。
            // 自动刷新不许猜——猜错会把 B 的正文写进一条来自 A 的条目，而且不响（Codex review P1）。
            var pick = CdsReportSyncTargets.PickDefaultSource(candidates.Count, allowGuess: !opts.RejectAmbiguousSource);
            if (pick == CdsSourcePick.Ambiguous)
                throw new InvalidOperationException(
                    $"这份报告没记来源，而「系统互联」里有 {candidates.Count} 条已授权的 CDS 连接——挑哪一条都是猜。"
                    + "请在 CDS 报告页手动重新保存一次这份报告，把来源钉住之后自动刷新才会接着跑。");
            conn = pick == CdsSourcePick.Single ? candidates[0] : null;
        }

        if (conn == null)
            throw new InvalidOperationException("未找到可用的 CDS 系统互联连接。请先在「系统互联」授权 CDS，或显式传 cdsBaseUrl + cdsAccessKey。");

        var token = await _infra.TryUnprotectLongTokenAsync(conn.Id, ct, revokeOnFailure: false);
        if (string.IsNullOrWhiteSpace(token))
            throw new InvalidOperationException("CDS 连接的全局令牌已失效，请到「系统互联」重新授权 CDS。");
        if (string.IsNullOrWhiteSpace(conn.PartnerBaseUrl))
            throw new InvalidOperationException("CDS 连接缺少 baseUrl。");

        return (conn.PartnerBaseUrl.TrimEnd('/'), token!);
    }

    /// <summary>
    /// 条目记着的地址已经找不到 active 连接时，看看是不是**同一台 CDS 换了地址重新授权**。
    ///
    /// 判据照搬仓库里既有的那条（`InfraAgentSessionService.FindActiveReplacementConnectionAsync`）：
    /// 同一台 = 同 partner + 同 projectId，**不看地址**——重新授权时地址本来就可能变。
    /// 不另立一套「稳定身份」，那会是新语义 + 数据迁移；这里只是把已有的判据用在同一件事上。
    ///
    /// 两道收紧，防它退化成「找不到就随便挑一条」：
    /// - 老地址必须真的对应一条记录在案的连接（重新授权把旧记录置为 revoked，不删）；
    /// - 那条记录必须有 projectId。projectId 为空时按空值去匹配会捞到一堆不相干的连接，
    ///   那就成了另一种形式的猜。
    /// </summary>
    private async Task<InfraConnection?> FindReauthorizedConnectionAsync(string normalizedSource, CancellationToken ct)
    {
        var known = await _db.InfraConnections
            .Find(c => c.Partner == "cds")
            .SortByDescending(c => c.UpdatedAt)
            .ToListAsync(ct);
        var previous = known.FirstOrDefault(c =>
            string.Equals(c.PartnerBaseUrl?.TrimEnd('/'), normalizedSource, StringComparison.OrdinalIgnoreCase));
        if (previous == null || string.IsNullOrWhiteSpace(previous.ProjectId)) return null;

        return known.FirstOrDefault(c =>
            c.Id != previous.Id
            && string.Equals(c.Status, "active", StringComparison.OrdinalIgnoreCase)
            && string.Equals(c.ProjectId, previous.ProjectId, StringComparison.Ordinal));
    }

    private async Task<DocumentStore> ResolveStoreAsync(string userId, string? storeId, CancellationToken ct)
    {
        if (!string.IsNullOrWhiteSpace(storeId))
        {
            var existing = await _db.DocumentStores.Find(s => s.Id == storeId).FirstOrDefaultAsync(ct);
            if (existing == null) throw new InvalidOperationException("指定的目标知识库不存在。");
            // 鉴权：只允许导入到自己拥有的知识库。否则登录用户拿到别人的私有 storeId 就能
            // 把 CDS 报告写进那个库(Codex review P2)。CDS 报告镜像按设计就是导入自己的库；
            // 团队共享 / PM 项目成员的写入语义仍走常规 document-store 写端点。
            if (existing.OwnerId != userId)
                throw new InvalidOperationException("无权写入指定的目标知识库（只能导入到自己拥有的知识库）。");
            return existing;
        }

        var store = await _db.DocumentStores
            .Find(s => s.OwnerId == userId && s.AppKey == CdsReportImportWorker.CdsReportStoreAppKey)
            .FirstOrDefaultAsync(ct);
        if (store != null) return store;

        store = new DocumentStore
        {
            Name = "CDS 验收报告",
            Description = "从 CDS 验收中心同步的验收报告（只读镜像，按 contentHash 增量）。",
            OwnerId = userId,
            AppKey = CdsReportImportWorker.CdsReportStoreAppKey,
            Tags = new List<string> { "CDS", "验收" },
        };
        await _db.DocumentStores.InsertOneAsync(store, cancellationToken: ct);
        return store;
    }

    private static void TrackWatermark(CdsReportListItem r, ref DateTime watermark)
    {
        if (DateTime.TryParse(r.UpdatedAt, out var ua))
        {
            var u = ua.ToUniversalTime();
            if (u > watermark) watermark = u;
        }
    }

    /// <summary>从 CDS 列表项构造 MAP 条目的标题/标签/元数据（不依赖正文，可在 contentHash 命中时复用）。</summary>
    private static (string title, List<string> tags, Dictionary<string, string> metadata) BuildEntryMeta(CdsReportListItem r, string baseUrl)
    {
        var title = string.IsNullOrWhiteSpace(r.Title) ? "CDS 验收报告" : r.Title!;
        var metadata = new Dictionary<string, string>
        {
            ["cdsReportId"] = r.Id,
            ["cdsProjectId"] = r.ProjectId ?? string.Empty,
            ["cdsProjectSlug"] = r.ProjectSlug ?? string.Empty,
            ["verdict"] = r.Verdict ?? string.Empty,
            ["cdsUpdatedAt"] = r.UpdatedAt ?? string.Empty,
            ["cdsSourceBaseUrl"] = baseUrl,
        };
        var tags = string.IsNullOrWhiteSpace(r.Verdict)
            ? new List<string>()
            : new List<string> { VerdictTag(r.Verdict!) };
        return (title, tags, metadata);
    }

    private static bool MetadataEquals(Dictionary<string, string>? a, Dictionary<string, string> b)
    {
        var left = a ?? new Dictionary<string, string>();
        if (left.Count != b.Count) return false;
        foreach (var kv in b)
            if (!left.TryGetValue(kv.Key, out var v) || v != kv.Value) return false;
        return true;
    }

    private static string VerdictTag(string verdict) => verdict switch
    {
        "pass" => "通过",
        "conditional" => "有条件通过",
        "fail" => "不通过",
        _ => verdict,
    };

    private static string Sha256Hex(string input)
    {
        using var sha = SHA256.Create();
        var bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(input));
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }

    private sealed class CdsReportListResponse
    {
        public List<CdsReportListItem>? Reports { get; set; }
    }

    private sealed class CdsReportListItem
    {
        public string Id { get; set; } = string.Empty;
        public string? Title { get; set; }
        public string? Format { get; set; }
        public string? Verdict { get; set; }
        public string? ProjectId { get; set; }
        public string? ProjectSlug { get; set; }
        public string? CreatedAt { get; set; }
        public string? UpdatedAt { get; set; }
    }
}

/// <summary>导入参数。</summary>
public class CdsReportImportOptions
{
    /// <summary>复用某个已存的 CDS 系统互联连接（不填则取最近活跃的 Partner=cds 连接）。</summary>
    public string? ConnectionId { get; set; }
    /// <summary>显式 CDS baseUrl（与 cdsAccessKey 一起用，覆盖连接解析，便于测试）。</summary>
    public string? CdsBaseUrl { get; set; }
    /// <summary>显式全局 key（X-AI-Access-Key）。</summary>
    public string? CdsAccessKey { get; set; }
    /// <summary>已授权 CDS 连接的来源地址；只用于匹配系统互联记录，不会作为任意请求地址使用。</summary>
    public string? SourceBaseUrl { get; set; }
    /// <summary>只拉某 CDS 项目的报告；不填拉全部（含全局）。</summary>
    public string? ProjectId { get; set; }
    /// <summary>只拉某一份 CDS 报告；用于验收中心右键一键保存。</summary>
    public string? ReportId { get; set; }
    /// <summary>目标知识库 Id；不填则 find-or-create「CDS 验收报告」。</summary>
    public string? StoreId { get; set; }
    /// <summary>忽略增量水位，全量重拉。</summary>
    public bool Full { get; set; }

    /// <summary>
    /// 没记来源、而已授权的 CDS 连接不止一条时，宁可这一份失败，也不挑一条接着拉。
    ///
    /// 每小时的自动刷新走这条。手动导入维持原样：那是人当场发起的，挑错他看得见、能重来；
    /// 自动刷新挑错则是把 CDS-B 的正文写进一条来自 CDS-A 的条目，不响，也没人会去看
    ///（Codex review P1）。
    /// </summary>
    public bool RejectAmbiguousSource { get; set; }

    /// <summary>
    /// 不要动库上那四个归**跨库同步**所有的展示字段（PeerSyncStatus / NodeName / NodeBaseUrl /
    /// LastResult）。每小时的自动刷新走这条——否则一个既走 peer-sync 又存过 CDS 报告的库，
    /// 其真正的对端同步状态会被每小时覆盖成「CDS 验收中心」（Codex review P2）。
    /// </summary>
    public bool SkipPeerSyncDisplayFields { get; set; }
}

/// <summary>导入结果。</summary>
public class CdsReportImportResult
{
    public int Total { get; set; }
    public int Imported { get; set; }
    public int Updated { get; set; }
    public int Skipped { get; set; }
    public int Failed { get; set; }
    public string StoreId { get; set; } = string.Empty;
    public string StoreName { get; set; } = string.Empty;
    public string CdsBaseUrl { get; set; } = string.Empty;
    public List<string> Messages { get; set; } = new();
}
