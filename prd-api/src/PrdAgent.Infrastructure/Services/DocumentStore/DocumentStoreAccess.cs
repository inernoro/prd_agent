using MongoDB.Driver;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;
using Store = PrdAgent.Core.Models.DocumentStore;

namespace PrdAgent.Infrastructure.Services.DocumentStore;

/// <summary>
/// 知识库页面和会话工具共用条目读写规则。公开只影响读取。
/// 仅 HTTP 请求可以传入中间件核实过的产品协作范围。
/// </summary>
public sealed class DocumentStoreAccess(
    MongoDbContext db, Func<Task<IReadOnlyList<string>>> getPermissions,
    Func<string, bool>? hasProductCollaboration = null, CancellationToken ct = default)
{
    private static bool IsTeamShared(Store s, List<string> myTeamIds)
        => s.SharedTeamIds != null && s.SharedTeamIds.Any(myTeamIds.Contains);

    /// <summary>可写：拥有者 或 团队成员（决策 10 全员可编辑；不含 public）；项目库走项目成员判定</summary>
    public async Task<bool> CanWriteStoreAsync(Store s, string userId, List<string> myTeamIds)
        => s.OwnerId == userId || IsTeamShared(s, myTeamIds) || await IsPmProjectMemberAsync(s, userId, write: true)
           || await IsProductKnowledgeMemberAsync(s, userId)
           || await IsShituKnowledgeWritableAsync(s);

    /// <summary>可读：拥有者 或 公开 或 团队成员；项目库走项目成员判定（含观察者/干系人）；产品库走产品成员判定</summary>
    public async Task<bool> CanReadStoreAsync(Store s, string userId, List<string> myTeamIds)
        => s.OwnerId == userId || s.IsPublic || IsTeamShared(s, myTeamIds) || await IsPmProjectMemberAsync(s, userId, write: false)
           || await IsProductKnowledgeMemberAsync(s, userId)
           || await IsShituKnowledgeReadableAsync(s);

    private async Task<bool> IsShituKnowledgeReadableAsync(Store s)
    {
        if (string.IsNullOrEmpty(s.ShituCategoryRef)) return false;
        var permissions = await getPermissions();
        return permissions.Contains(AdminPermissionCatalog.Super)
               || permissions.Contains(AdminPermissionCatalog.ShituAgentUse)
               || permissions.Contains(AdminPermissionCatalog.ShituAgentManage);
    }

    private async Task<bool> IsShituKnowledgeWritableAsync(Store s)
    {
        if (string.IsNullOrEmpty(s.ShituCategoryRef)) return false;
        var permissions = await getPermissions();
        return permissions.Contains(AdminPermissionCatalog.Super)
               || permissions.Contains(AdminPermissionCatalog.ShituAgentManage);
    }

    /// <summary>
    /// 产品知识库访问判定：仅当 store.ProductKnowledgeRef 非空时生效（格式 product:{id} / version:{id}）。
    /// 产品 owner、成员、全局产品管理权限（Super/ProductAgentAdmin/ProductAgentManage）均可读写
    /// （与 product-agent 的 FindAccessibleProductAsync 访问语义完全对齐）。
    /// </summary>
    private async Task<bool> IsProductKnowledgeMemberAsync(Store s, string userId)
    {
        if (hasProductCollaboration?.Invoke(s.Id) == true)
            return true;
        if (string.IsNullOrEmpty(s.ProductKnowledgeRef)) return false;
        // 与 ProductAgentController.CanManage() 对齐：全局产品管理权限可读写所有产品知识库。
        // 否则管理员能通过 find-or-create 拿到 storeId，却在本控制器被拒（"文档空间不存在"）。
        var permissions = await getPermissions();
        if (permissions.Contains(AdminPermissionCatalog.Super)
            || permissions.Contains(AdminPermissionCatalog.ProductAgentAdmin)
            || permissions.Contains(AdminPermissionCatalog.ProductAgentManage))
            return true;
        var parts = s.ProductKnowledgeRef.Split(':', 2);
        if (parts.Length != 2) return false;
        string? productId = parts[0] switch
        {
            "product" => parts[1],
            "version" => (await db.ProductVersions.Find(x => x.Id == parts[1] && !x.IsDeleted).FirstOrDefaultAsync(ct))?.ProductId,
            _ => null,
        };
        if (string.IsNullOrEmpty(productId)) return false;
        var p = await db.Products.Find(x => x.Id == productId && !x.IsDeleted).FirstOrDefaultAsync(ct);
        if (p == null) return false;
        return p.OwnerId == userId || p.MemberIds.Contains(userId);
    }

    /// <summary>
    /// 项目知识库访问判定：仅当 store.PmProjectId 非空时生效。
    /// write=true → owner/leader/成员；write=false（读）→ 额外放行观察者与干系人。
    /// </summary>
    public async Task<bool> IsPmProjectMemberAsync(Store s, string userId, bool write)
    {
        if (string.IsNullOrEmpty(s.PmProjectId)) return false;
        var p = await db.PmProjects.Find(x => x.Id == s.PmProjectId && !x.IsDeleted).FirstOrDefaultAsync(ct);
        if (p == null) return false;
        if (p.OwnerId == userId || p.LeaderId == userId || p.MemberIds.Contains(userId)) return true;
        if (write) return false;
        return p.ObserverIds.Contains(userId) || (p.Stakeholders?.Any(st => st.UserId == userId) ?? false);
    }
}
