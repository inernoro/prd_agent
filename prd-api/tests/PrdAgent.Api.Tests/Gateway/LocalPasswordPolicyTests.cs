using System.IO;
using PrdAgent.LlmGw.Auth;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

/// <summary>
/// 网关本地口令准入判定的守卫。
///
/// 起因：MAP 一键登录自动建的网关账号，用户名是 map-{hash}、口令是建号时随机生成的，
/// 两个值没有任何人知道；而改密无条件要求旧口令，于是这类账号既登不进来也改不了口令。
/// 豁免旧口令是敏感放宽，判定必须只有一处定义、且每种账号形态都钉死断言——
/// 判据一旦悄悄放宽到独立口令账号，就等于任何持有会话的人都能无凭据改密。
/// </summary>
public class LocalPasswordPolicyTests
{
    [Fact]
    public void FederatedAccount_BeforeAnyHumanClaim_SkipsOldPassword()
    {
        // 口令是建号时随机生成的，世上无人知道；要求旧口令等于永久锁死。
        Assert.False(LocalPasswordPolicy.RequiresOldPassword("map", passwordChangedByUser: false));
        Assert.False(LocalPasswordPolicy.HasUsablePassword("map", passwordChangedByUser: false));
    }

    [Fact]
    public void FederatedAccount_AfterHumanClaim_RequiresOldPasswordOnAPasswordSession()
    {
        // 用口令登录进来的会话不证明 SSO 身份，认领之后回到常规校验。
        Assert.True(LocalPasswordPolicy.RequiresOldPassword("map", passwordChangedByUser: true));
        Assert.True(LocalPasswordPolicy.HasUsablePassword("map", passwordChangedByUser: true));
    }

    [Fact]
    public void FederatedSession_AlwaysSkipsOldPassword_SoForgettingItIsNotALockout()
    {
        // 忘记口令的人重新从 MAP 一键登录进来，必须能直接设新口令。
        // 否则「认领口令」本身就把账号第二次锁死——正是这次要修的那种断头。
        // 拦不住任何人：持有这种会话的人此刻本来就能再走一遍 SSO。
        Assert.False(LocalPasswordPolicy.RequiresOldPassword("map", true, sessionFromFederatedLogin: true));
        Assert.False(LocalPasswordPolicy.RequiresOldPassword("map", false, sessionFromFederatedLogin: true));
        // 但账号确实有口令这件事不变——会话怎么来的不改变账号属性。
        Assert.True(LocalPasswordPolicy.HasUsablePassword("map", passwordChangedByUser: true));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    public void LocalAccount_AlwaysRequiresOldPassword(string? identityProvider)
    {
        // 独立口令账号的口令来自部署环境变量，是「有人知道的」。
        // 这两条断言是安全边界：一旦放宽，持有任意会话即可无凭据改密。
        Assert.True(LocalPasswordPolicy.RequiresOldPassword(identityProvider, passwordChangedByUser: false));
        Assert.True(LocalPasswordPolicy.RequiresOldPassword(identityProvider, passwordChangedByUser: true));
    }

    [Theory]
    [InlineData("Inernoro", "inernoro")]
    [InlineData("  gw.admin  ", "gw.admin")]
    [InlineData("a_b-c9", "a_b-c9")]
    public void Username_IsNormalizedToLowercase(string raw, string expected)
    {
        // 登录查询区分大小写，不统一就会出现「看着一样却登不进」的两个账号。
        Assert.True(LocalPasswordPolicy.TryNormalizeUsername(raw, out var normalized, out var error));
        Assert.Null(error);
        Assert.Equal(expected, normalized);
    }

    [Theory]
    [InlineData("ab")]                                   // 太短
    [InlineData("this-name-is-far-too-long-to-accept-x")] // 太长
    [InlineData(".leading-dot")]                          // 非字母数字开头
    [InlineData("has space")]
    [InlineData("has@at")]
    [InlineData("中文名")]
    public void Username_RejectsMalformedInput(string raw)
    {
        Assert.False(LocalPasswordPolicy.TryNormalizeUsername(raw, out _, out var error));
        Assert.False(string.IsNullOrWhiteSpace(error));
    }

    [Theory]
    [InlineData("map-abc123")]
    [InlineData("MAP-ABC123")]
    public void Username_RejectsAutoProvisionedPrefix(string raw)
    {
        // map- 是一键登录自动建号的命名空间。放任真人占用，
        // 下一个 SSO 用户就会撞上唯一索引直接建不出账号。大小写变体同样要挡住。
        Assert.False(LocalPasswordPolicy.TryNormalizeUsername(raw, out _, out var error));
        Assert.Contains(LocalPasswordPolicy.ReservedUsernamePrefix, error);
    }
}

/// <summary>
/// 账号自助管理这条链路的接线守卫。
///
/// 上面的纯函数测试只能证明判定本身对；判定接没接进端点、页面有没有入口，
/// 删掉都不会让任何用例变红——网关此前正是这样断头的：改密逻辑一直在，
/// 只是从来没有一个入口能走到它。所以这几条按物理路径读源码钉死接线。
/// </summary>
public class AccountSelfServiceWiringTests
{
    private static string ReadRepoFile(string relative)
    {
        var dir = new DirectoryInfo(Directory.GetCurrentDirectory());
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "llmgw")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        var full = Path.Combine(dir!.FullName, relative);
        Assert.True(File.Exists(full), $"找不到 {relative}");
        return File.ReadAllText(full);
    }

    [Fact]
    public void ChangePasswordEndpoint_DelegatesTheExemptionToThePolicy()
    {
        var program = ReadRepoFile("llmgw/console-api/Program.cs");

        // 端点必须走共享判定源。自己就地写一份 identityProvider == "map" 的条件，
        // 上面那组安全断言就管不到它了。
        Assert.Contains("LocalPasswordPolicy.RequiresOldPassword(", program);
        Assert.Contains("user.IdentityProvider, user.PasswordChangedByUser, fromFederatedSession)", program);
        // 会话来源必须真的从 token 里读，不能凭账号属性猜。
        Assert.Contains("http.User.FindFirst(GwJwt.FederatedSessionClaim)?.Value == \"1\"", program);
        // 口令登录不授予联邦标记。MAP 直接登录才有该标记，预览授权必须随会话传入。
        Assert.Contains("gwJwt.Issue(user, tenant, membership);", program);
        Assert.Matches(
            @"gwJwt\.Issue\(gwUser, tenant, membership, mapSsoLifetime,\s+" +
            @"federatedSession: grant is null, previewGrant: grant\)", program);
        Assert.Contains("if (requiresOldPassword && !PasswordHasher.Verify(oldPwd, user.PasswordHash))", program);
        // 联邦账号的自动用户名没人记得住，不能改名的话设了口令也登不进来。
        Assert.Contains("LocalPasswordPolicy.TryNormalizeUsername", program);
        Assert.Contains("\"USERNAME_TAKEN\"", program);
    }

    [Fact]
    public void ChangePasswordEndpoint_BlocksPreviewBeforeCheckingTheOldPassword()
    {
        var program = ReadRepoFile("llmgw/console-api/Program.cs");
        // 改密入口必须首先拒绝预览会话，即使用户满足普通 SSO 的旧口令豁免条件。
        Assert.Matches(
            @"app\.MapPost\(""/gw/auth/change-password"",[^\n]*\s*\{\s*" +
            @"if \(GwJwt\.IsPreviewSession\(http\.User\)\)\s*" +
            @"return Json\(ApiEnvelope<ChangePasswordResultDto>\.Fail\(" +
            @"""INDEPENDENT_LOGIN_REQUIRED"",[^;]+,\s*403\);", program);
    }

    [Fact]
    public void AccountEndpoint_TellsTheUserWhatTheirLoginNameIs()
    {
        var program = ReadRepoFile("llmgw/console-api/Program.cs");
        Assert.Contains("\"/gw/auth/account\"", program);
        // 任何角色都要能管自己的凭据，不能挂在按角色收窄的策略上。
        //
        // 判据不再切「往后 2200 个字符」那种魔数窗口：处理器一长，.RequireAuthorization()
        // 就被挤出窗口，判据凭空变红，而端点其实一切正常（实测就是这么红的：它落在
        // 偏移 2345，只超出 145 个字符）。改成「从本端点注册开始，到下一个 app.Map 之前」
        // ——这才是这一条注册语句真正的范围，处理器再长也不会误判。
        var idx = program.IndexOf("\"/gw/auth/account\"", System.StringComparison.Ordinal);
        var nextMap = program.IndexOf("app.Map", idx + 1, System.StringComparison.Ordinal);
        var block = nextMap < 0 ? program[idx..] : program[idx..nextMap];
        Assert.Contains(".RequireAuthorization();", block);
    }

    [Fact]
    public void SsoProvisioning_PrefersTheMapUsernameOverTheGeneratedOne()
    {
        var program = ReadRepoFile("llmgw/console-api/Program.cs");

        // 一键登录进来的人不该被迫记住第二个名字：建号就用 MAP 用户名，
        // 只有不合法或被占用才退回 map-{hash}。
        Assert.Contains("preferredUsername is not null && !preferredTaken ? preferredUsername : fallbackUsername", program);
        // 存量账号（还叫自动名）在下次一键登录时就地自愈。
        Assert.Contains("gwUser.Username.StartsWith(LocalPasswordPolicy.ReservedUsernamePrefix", program);
        // MAP 那边改了名要跟着刷新，否则建议值是过期的。
        Assert.Contains(".Set(x => x.ExternalUsername, mapUsername)", program);
        // 冲突时不能闷声退回自动名——账号页要说清「为什么你不能用自己那个名字」。
        Assert.Contains("SuggestedUsername = suggestedUsername", program);
        Assert.Contains("SuggestedUsernameTaken = suggestedTaken", program);

        var page = ReadRepoFile("llmgw/web/src/pages/AccountSecurityPage.tsx");
        Assert.Contains("suggestedUsernameTaken", page);
        Assert.Contains("已被网关上的其他账号占用", page);
    }

    [Fact]
    public void Console_HasAReachableEntryToAccountSecurity()
    {
        // 断头的那一半：后端能改密，但用户菜单里没有任何入口能走到。
        var layout = ReadRepoFile("llmgw/web/src/components/ConsoleLayout.tsx");
        Assert.Contains("/account", layout);

        var app = ReadRepoFile("llmgw/web/src/App.tsx");
        Assert.Contains("path=\"/account\"", app);
        Assert.Contains("AccountSecurityPage", app);
    }
}
