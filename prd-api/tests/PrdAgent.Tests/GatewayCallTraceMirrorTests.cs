using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.LlmGw.LogicalModels;
using Xunit;

namespace PrdAgent.Tests;

/// <summary>
/// 「调用全貌」面板的推演判据，与运行时真实挑选判据的**行为对照**。
///
/// 为什么必须有这条：面板的全部价值建立在「它说会落到谁，实际就落到谁」上。
/// 两份判据一旦漂了，面板给的是一份看着很确定的假话——比不给还糟，而且不会有任何东西发现。
///
/// 权威定义在 <see cref="GatewayRouteSelection"/>（ModelResolver 直接调它）；
/// 镜像在 <see cref="CallTracePlanner"/>（console-api 按既定架构不引用 PrdAgent.*，只能留一份）。
/// 本测试项目是全仓唯一同时引用两者的地方，所以对照只能在这里做。
///
/// 对照的是**行为不是源码**：扫源码只能证明那几行字面量还在，证明不了两边算出同一个答案。
/// 排序权重改了、跳过条件多了一项、tie-break 换了字段——源码扫描全都看不出来，这里会红。
/// </summary>
public sealed class GatewayCallTraceMirrorTests
{
    private static GatewayRouteSelection.RouteCandidate Core(
        string id, int priority, int weight, int health, bool enabled, bool targetUsable = true)
        => new(id, priority, weight, health, enabled, targetUsable);

    private static CallTracePlanner.RouteCandidate Mirror(
        string id, int priority, int weight, int health, bool enabled, bool targetUsable = true)
        => new(id, priority, weight, health, enabled, targetUsable);

    /// <summary>
    /// 覆盖用的输入集。每一组都对应一种真实会出现的库状态，不是随手编的排列——
    /// 排序只在「有东西能把两条线路分开」时才看得出差别，所以每组都刻意让某一级排序生效。
    /// </summary>
    public static TheoryData<string, (string Id, int Priority, int Weight, int Health, bool Enabled, bool TargetUsable)[]> Cases()
    {
        var data = new TheoryData<string, (string, int, int, int, bool, bool)[]>();
        data.Add("空线路", []);
        data.Add("单条健康", [("a", 10, 100, 0, true, true)]);
        data.Add("顺位分先后", [("a", 20, 100, 0, true, true), ("b", 10, 100, 0, true, true)]);
        data.Add("健康压过顺位", [("a", 10, 100, 1, true, true), ("b", 90, 100, 0, true, true)]);
        data.Add("同顺位同健康按标识定序", [("b", 10, 100, 0, true, true), ("a", 10, 100, 0, true, true)]);
        data.Add("熔断的不参与", [("a", 10, 100, 2, true, true), ("b", 20, 100, 0, true, true)]);
        data.Add("停用的不参与", [("a", 10, 100, 0, false, true), ("b", 20, 100, 0, true, true)]);
        data.Add("既停用又熔断", [("a", 10, 100, 2, false, true), ("b", 20, 100, 0, true, true)]);
        data.Add("全部不参与", [("a", 10, 100, 2, true, true), ("b", 20, 100, 0, false, true)]);
        data.Add("降级的仍然参与", [("a", 10, 100, 1, true, true), ("b", 20, 100, 1, true, true)]);
        data.Add("权重悬殊", [("a", 10, 90, 0, true, true), ("b", 20, 10, 0, true, true)]);
        data.Add("权重为零按一算", [("a", 10, 0, 0, true, true), ("b", 20, 0, 0, true, true)]);
        data.Add("权重为负按一算", [("a", 10, -5, 0, true, true), ("b", 20, 3, 0, true, true)]);
        data.Add("三条混合", [("a", 10, 50, 1, true, true), ("b", 10, 30, 0, true, true), ("c", 5, 20, 2, true, true)]);
        // 目标不可用：线路自己好好的，但它指向的物理模型（或所属上游）被停用了。
        // 运行时按 Offering 查目标时过滤掉它；面板必须说得出这个原因。
        // 2026-09-14 线上真实形态：default-chat 队首指向的 chat-latest 物理模型是停用的。
        data.Add("目标被停用", [("a", 10, 100, 0, true, false), ("b", 20, 100, 0, true, true)]);
        data.Add("目标被停用且自己也停用", [("a", 10, 100, 0, false, false), ("b", 20, 100, 0, true, true)]);
        data.Add("目标被停用且熔断", [("a", 10, 100, 2, true, false), ("b", 20, 100, 0, true, true)]);
        data.Add("全部目标不可用", [("a", 10, 100, 0, true, false), ("b", 20, 100, 0, true, false)]);
        data.Add("真实规模十条", Enumerable.Range(0, 10)
            .Select(i => ($"r{i:D2}", i * 10, 100 - i * 7, i % 3, i % 5 != 4, i % 7 != 3))
            .ToArray());
        return data;
    }

    [Theory]
    [MemberData(nameof(Cases))]
    public void 跳过原因_两边逐条相同(string label, (string Id, int Priority, int Weight, int Health, bool Enabled, bool TargetUsable)[] rows)
    {
        foreach (var row in rows)
        {
            var core = GatewayRouteSelection.SkipReason(Core(row.Id, row.Priority, row.Weight, row.Health, row.Enabled, row.TargetUsable));
            var mirror = CallTracePlanner.SkipReason(Mirror(row.Id, row.Priority, row.Weight, row.Health, row.Enabled, row.TargetUsable));
            Assert.Equal(core, mirror);
        }
        Assert.NotNull(label);
    }

    [Theory]
    [MemberData(nameof(Cases))]
    public void 排队顺序_两边逐条相同(string label, (string Id, int Priority, int Weight, int Health, bool Enabled, bool TargetUsable)[] rows)
    {
        var core = rows.Select(r => Core(r.Id, r.Priority, r.Weight, r.Health, r.Enabled, r.TargetUsable)).ToList();
        var mirror = rows.Select(r => Mirror(r.Id, r.Priority, r.Weight, r.Health, r.Enabled, r.TargetUsable)).ToList();

        // seed 必须扫一遍：按权重分配时旋转落点全靠它，只测一个 seed 等于只测了一种落点。
        foreach (var weighted in new[] { false, true })
        {
            foreach (var seed in new uint[] { 0, 1, 7, 99, 1000, uint.MaxValue })
            {
                var coreQueue = GatewayRouteSelection.Queue(core, weighted, seed).Select(x => x.Id).ToList();
                var mirrorQueue = CallTracePlanner.Queue(mirror, weighted, seed).Select(x => x.Id).ToList();
                Assert.Equal(coreQueue, mirrorQueue);
            }
        }
        Assert.NotNull(label);
    }

    [Theory]
    [MemberData(nameof(Cases))]
    public void 权重分配比例_两边逐条相同(string label, (string Id, int Priority, int Weight, int Health, bool Enabled, bool TargetUsable)[] rows)
    {
        var core = GatewayRouteSelection.WeightShare(
            rows.Select(r => Core(r.Id, r.Priority, r.Weight, r.Health, r.Enabled, r.TargetUsable)).ToList());
        var mirror = CallTracePlanner.WeightShare(
            rows.Select(r => Mirror(r.Id, r.Priority, r.Weight, r.Health, r.Enabled, r.TargetUsable)).ToList());
        Assert.Equal(core.Select(x => (x.Id, x.Percent)), mirror.Select(x => (x.Id, x.Percent)));
        Assert.NotNull(label);
    }

    [Theory]
    [InlineData("weighted", true)]
    [InlineData("WEIGHTED", true)]
    [InlineData("priority", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void 策略识别_两边相同(string? strategy, bool expected)
    {
        Assert.Equal(expected, GatewayRouteSelection.IsWeighted(strategy));
        Assert.Equal(expected, CallTracePlanner.IsWeighted(strategy));
        Assert.Equal(expected, CallTracePlanner.IsWeighted(strategy));
    }

    /// <summary>
    /// 跳过原因的文案也要对齐：它是产品语义，会直接出现在面板上。
    /// 两边各写各的文案不会让排序出错，但会让人在两个地方看到两种说法。
    /// </summary>
    /// <summary>
    /// 加权分配不许跨健康档：降级线路无论权重多大，都不该被旋到健康线路前面。
    ///
    /// 这条不是镜像对照（那种只保证两边一样，一起错也算一致），是**行为**断言。
    /// 它断的是上一步的健康排序不会被下一步的权重旋转吃掉：主流量继续打向一条
    /// 已经在累积失败的上游，而排序代码单看完全正确。
    ///
    /// 判据遍历全部 seed 落点：只测一个 seed 的话，恰好没旋到降级那条就会判绿。
    /// </summary>
    [Fact]
    public void 加权分配不许把降级线路旋到健康线路前面()
    {
        // 降级那条权重压倒性地大（999 : 1）——跨档旋转的话它几乎必然占据队首。
        var rows = new[]
        {
            ("healthy", 50, 1, 0, true, true),
            ("degraded", 10, 999, 1, true, true),
        };
        var authoritative = rows
            .Select(x => new GatewayRouteSelection.RouteCandidate(x.Item1, x.Item2, x.Item3, x.Item4, x.Item5, x.Item6))
            .ToList();
        var mirrored = rows
            .Select(x => new CallTracePlanner.RouteCandidate(x.Item1, x.Item2, x.Item3, x.Item4, x.Item5, x.Item6))
            .ToList();

        for (uint seed = 0; seed < 1200; seed++)
        {
            Assert.Equal("healthy", GatewayRouteSelection.Queue(authoritative, weighted: true, seed)[0].Id);
            Assert.Equal("healthy", CallTracePlanner.Queue(mirrored, weighted: true, seed)[0].Id);
        }

        // 降级那条仍然在队列里当后备——这条规则是「不分流给它」，不是「把它摘掉」。
        var queue = GatewayRouteSelection.Queue(authoritative, weighted: true, seed: 0);
        Assert.Equal(2, queue.Count);
        Assert.Equal("degraded", queue[1].Id);

        // 面板报的分配比例，范围必须与真实旋转范围一致：降级那条不参与分配，就不该出现在比例里。
        var share = GatewayRouteSelection.WeightShare(authoritative);
        Assert.Single(share);
        Assert.Equal("healthy", share[0].Id);
        Assert.Equal(100.0, share[0].Percent);
    }

    [Fact]
    public void 跳过原因的文案两边逐字相同()
    {
        Assert.Equal(GatewayRouteSelection.SkipDisabled, CallTracePlanner.SkipDisabled);
        Assert.Equal(GatewayRouteSelection.SkipQuarantined, CallTracePlanner.SkipQuarantined);
        Assert.Equal(GatewayRouteSelection.SkipTargetDisabled, CallTracePlanner.SkipTargetDisabled);
        Assert.Equal(GatewayRouteSelection.HealthUnavailable, CallTracePlanner.HealthUnavailable);
    }

    /// <summary>
    /// 停用要排在熔断前面。一条既停用又熔断的线路，人要先知道它是被人关掉的——
    /// 「连续失败太多」会把人引去查上游，而那不是原因。
    /// </summary>
    [Fact]
    public void 既停用又熔断时先说停用()
    {
        var candidate = Core("x", 10, 100, GatewayRouteSelection.HealthUnavailable, enabled: false);
        Assert.Equal(GatewayRouteSelection.SkipDisabled, GatewayRouteSelection.SkipReason(candidate));
    }

    /// <summary>
    /// 跳过原因按「人该去改哪儿」排：线路自己被关掉 → 目标被关掉 → 熔断。
    /// 目标被停用时说成「连续失败太多」会把人引去查上游密钥，而那不是原因。
    /// </summary>
    [Fact]
    public void 目标被停用时说目标而不是熔断()
    {
        var quarantinedAndTargetOff = Core(
            "x", 10, 100, GatewayRouteSelection.HealthUnavailable, enabled: true, targetUsable: false);
        Assert.Equal(GatewayRouteSelection.SkipTargetDisabled,
            GatewayRouteSelection.SkipReason(quarantinedAndTargetOff));

        var healthyButTargetOff = Core("y", 10, 100, 0, enabled: true, targetUsable: false);
        Assert.Equal(GatewayRouteSelection.SkipTargetDisabled,
            GatewayRouteSelection.SkipReason(healthyButTargetOff));

        // 线路自己被关掉仍然优先：那是更直接的施动者
        var bothOff = Core("z", 10, 100, 0, enabled: false, targetUsable: false);
        Assert.Equal(GatewayRouteSelection.SkipDisabled, GatewayRouteSelection.SkipReason(bothOff));
    }

    /// <summary>
    /// 队首指向的物理模型被停用时，结论不许指着它说「会落到它」。
    /// 这是 2026-09-14 线上真实出现过的那一条：default-chat 的第 1 顺位 chat-latest
    /// 物理模型是停用的，运行时跳过它，而面板照样指着它。
    /// </summary>
    [Fact]
    public void 队首目标被停用时结论指向下一条()
    {
        var rows = new List<CallTracePlanner.RouteCandidate>
        {
            Mirror("head", 10, 100, 0, true, targetUsable: false),
            Mirror("next", 20, 100, 0, true, targetUsable: true),
        };
        var conclusion = CallTracePlanner.Conclusion(rows, weighted: false, id => $"上游-{id}");
        Assert.Contains("会落到 上游-next", conclusion);
        Assert.DoesNotContain("上游-head", conclusion);
    }

    /// <summary>
    /// 按权重分配时，结论句**不许**指名道姓说会落到谁。
    /// 运行时的 seed 由 requestId 派生，面板用固定 seed；说「会落到 A」在按权重时就是编的。
    /// </summary>
    [Fact]
    public void 按权重分配时结论只给比例不指名()
    {
        var rows = new List<CallTracePlanner.RouteCandidate>
        {
            Mirror("a", 10, 70, 0, true, true),
            Mirror("b", 20, 30, 0, true, true),
        };
        var conclusion = CallTracePlanner.Conclusion(rows, weighted: true, id => id);
        Assert.Contains("按权重", conclusion);
        Assert.Contains("70%", conclusion);
        Assert.Contains("30%", conclusion);
        Assert.DoesNotContain("会落到 a", conclusion);
    }

    /// <summary>按顺位时必须能指名道姓——这才是面板存在的理由。</summary>
    [Fact]
    public void 按顺位时结论指名道姓并说清还有几条后备()
    {
        var rows = new List<CallTracePlanner.RouteCandidate>
        {
            Mirror("b", 20, 100, 0, true, true),
            Mirror("a", 10, 100, 0, true, true),
        };
        var conclusion = CallTracePlanner.Conclusion(rows, weighted: false, id => $"上游-{id}");
        Assert.Contains("会落到 上游-a", conclusion);
        Assert.Contains("还有 1 条后备", conclusion);
    }

    /// <summary>一条都不参与时必须直说调不通，并说清是被停用还是被摘掉。</summary>
    [Fact]
    public void 全部不参与时结论直说调不通()
    {
        var allQuarantined = new List<CallTracePlanner.RouteCandidate>
        {
            Mirror("a", 10, 100, CallTracePlanner.HealthUnavailable, true, true),
            Mirror("b", 20, 100, CallTracePlanner.HealthUnavailable, true, true),
        };
        var text = CallTracePlanner.Conclusion(allQuarantined, weighted: false, id => id);
        Assert.Contains("现在调它会失败", text);
        Assert.Contains("2 条已被摘掉", text);

        var mixed = new List<CallTracePlanner.RouteCandidate>
        {
            Mirror("a", 10, 100, CallTracePlanner.HealthUnavailable, true, true),
            Mirror("b", 20, 100, 0, false, true),
        };
        var mixedText = CallTracePlanner.Conclusion(mixed, weighted: false, id => id);
        Assert.Contains("1 条被停用", mixedText);
        Assert.Contains("1 条已被摘掉", mixedText);

        // 目标被停用是第三种跳过原因，此前结论整个漏掉了它：两个计数都是 0，
        // 于是输出「0 条全被停用」——一句病句，还把运维真正要修的那条原因藏了起来。
        var targetDisabled = new List<CallTracePlanner.RouteCandidate>
        {
            Mirror("a", 10, 100, 0, true, false),
            Mirror("b", 20, 100, 0, true, false),
        };
        var targetText = CallTracePlanner.Conclusion(targetDisabled, weighted: false, id => id);
        Assert.Contains("2 条的上游模型被停用", targetText);
        Assert.DoesNotContain("0 条", targetText);

        // 三种混在一起时逐项都要出现，不能只报其中两种。
        var allThree = new List<CallTracePlanner.RouteCandidate>
        {
            Mirror("a", 10, 100, 0, false, true),
            Mirror("b", 20, 100, 0, true, false),
            Mirror("c", 30, 100, CallTracePlanner.HealthUnavailable, true, true),
        };
        var allThreeText = CallTracePlanner.Conclusion(allThree, weighted: false, id => id);
        Assert.Contains("1 条被停用", allThreeText);
        Assert.Contains("1 条的上游模型被停用", allThreeText);
        Assert.Contains("1 条已被摘掉", allThreeText);
    }

    /// <summary>一条线路都没有时不许说「会落到」什么——没有根就别长树。</summary>
    [Fact]
    public void 没有线路时直说没有线路()
    {
        var text = CallTracePlanner.Conclusion([], weighted: false, id => id);
        Assert.Contains("还没有线路", text);
        Assert.DoesNotContain("会落到", text);
    }

    /// <summary>唯一一条线路时要说清「失败就没有后备」，不能让人以为还有兜底。</summary>
    [Fact]
    public void 只有一条线路时说清没有后备()
    {
        var text = CallTracePlanner.Conclusion([Mirror("a", 10, 100, 0, true, true)], weighted: false, id => $"上游-{id}");
        Assert.Contains("唯一一条", text);
        Assert.Contains("没有后备", text);
    }

    // ---- 调用方这一维：不点名时「会不会落到这个模型」必须有主语 ----
    //
    // 2026-09-15 对抗审查抓到的 P1：面板那句「只给 appCallerCode 不点名时会落到它」此前只看
    // 模型自己（是不是默认、启用了没、有没有能接的线路），全程不问「谁在调」——
    // 一个样本判了一句全称命题（形状 1）。

    /// <summary>
    /// 两侧的 CallerReach 在全部输入组合上给同一个答案。
    ///
    /// 2026-09-16 判据从三档收到两档：模型池退场后运行时不再看 AllowedModelPoolIds，
    /// 只要放行就认这张目录，所以输入只剩「放行与否」一个维度，穷举它。
    /// 调用方代码仍然入参，是为了钉住「答案不许再跟调用方是谁有关」——
    /// 一旦有人又往里塞一份名单，同一个布尔值会在不同代码上给出不同答案，这条会红。
    /// </summary>
    [Theory]
    [InlineData("chat-caller", true)]
    [InlineData("chat-caller", false)]
    [InlineData("visual-agent.image.text2img::generation", true)]
    [InlineData("visual-agent.image.text2img::generation", false)]
    [InlineData("visual-agent.image.img2img::generation", true)]
    [InlineData("visual-agent.image.vision::generation", true)]
    public void 调用方判据两侧一致(string code, bool trafficAllowed)
    {
        var core = GatewayRouteSelection.Reach(
            new GatewayRouteSelection.CallerBinding(code, trafficAllowed));
        var mirror = CallTracePlanner.Reach(
            new CallTracePlanner.CallerBinding(code, trafficAllowed));
        Assert.Equal(core.ToString(), mirror.ToString());

        // 放行与否是唯一的判据：同一个布尔值，换哪个调用方代码都必须是同一个答案。
        var other = GatewayRouteSelection.Reach(
            new GatewayRouteSelection.CallerBinding("some-other-caller", trafficAllowed));
        Assert.Equal(core.ToString(), other.ToString());
    }

    /// <summary>
    /// 枚举值两侧逐项相同（名称与顺序）。
    ///
    /// 上面那条 Theory 比的是字符串名，所以加一个值漏在一侧不会被它抓到——
    /// 那种漏法正好是「新增一种去向，面板不认识」，必须单独钉。
    /// </summary>
    [Fact]
    public void 调用方去向的枚举两侧逐项相同()
    {
        Assert.Equal(
            Enum.GetNames<GatewayRouteSelection.CallerReach>(),
            Enum.GetNames<CallTracePlanner.CallerReach>());
    }

    /// <summary>
    /// 走不到这张目录的只剩一种人：状态未放行的。
    ///
    /// 这条替代了原来那条「配了专属池的调用方不点名时不落到默认对外模型」。
    /// 模型池 2026-09-15 退场之后那条断言变成了**反向锁死一个 bug**（形状 4a）：
    /// 它逐字要求面板继续用一个运行时已经不读的历史字段下结论。实证——
    /// `document-store.transcribe-summary::chat` 名下还留着 AllowedModelPoolIds，
    /// 面板据此说它「点名与不点名都走不到 default-chat」，真打一次点名却落到了
    /// default-chat 的队首。结论是反的，而那条测试还在保护它。
    /// </summary>
    [Fact]
    public void 放行的调用方一律认这张目录()
    {
        var reach = CallTracePlanner.Reach(
            new CallTracePlanner.CallerBinding("any-caller", TrafficAllowed: true));
        Assert.Equal(CallTracePlanner.CallerReach.UsesModelCatalog, reach);
        Assert.Contains("会落到这个模型", CallTracePlanner.UnnamedVerdict(reach, modelServesUnnamed: true));

        var rejected = CallTracePlanner.Reach(
            new CallTracePlanner.CallerBinding("any-caller", TrafficAllowed: false));
        Assert.Equal(CallTracePlanner.CallerReach.TrafficRejected, rejected);
        Assert.Contains("发不出去", CallTracePlanner.UnnamedVerdict(rejected, modelServesUnnamed: true));
    }

    /// <summary>
    /// 状态放行判据两侧一致。
    ///
    /// 取值刻意包含真实库里出现过的四种、大小写与空白的变体、以及一个没见过的串——
    /// 归一化少做一步（比如忘了 ToLower），这里就会红。
    /// </summary>
    [Theory]
    [InlineData("discovered")]
    [InlineData("configured")]
    [InlineData("active")]
    [InlineData("disabled")]
    [InlineData("Active")]
    [InlineData("  active  ")]
    [InlineData("")]
    [InlineData(null)]
    [InlineData("something-new")]
    public void 调用方状态放行判据两侧一致(string? status)
        => Assert.Equal(
            GatewayAppCallerPolicy.AllowsTraffic(status),
            CallTracePlanner.AllowsTraffic(status));

    /// <summary>
    /// 半开试探判据两侧一致。
    ///
    /// 为什么必须对照：运行时在走常规队列**之前**会先试着认领一条已摘掉的线路顶到队首
    /// （ModelResolver.TryClaimHalfOpenOfferingAsync），而面板那一侧把不可用线路整个排除了。
    /// 两边对这句「这条线路有没有可能被拿去试探」的答案一旦分叉，面板就会指着一条健康线路
    /// 说「下一跳是它」，实际那次请求先打的是另一条（第 75 轮 review）。
    ///
    /// 对照的是**除 Enabled 之外**的三条：Enabled 在运行时是写在 Mongo 认领过滤器里的
    /// （fb.Eq(x =&gt; x.Enabled, true)），不在纯函数里，所以由下面那条单独钉。
    /// </summary>
    [Theory]
    [InlineData(2, null, null, null, true)]            // 摘掉、从没失败过、无租约 → 可试探
    [InlineData(0, null, null, null, false)]           // 健康的不进半开
    [InlineData(1, null, null, null, false)]           // 降权的也不进
    [InlineData(2, 30, null, null, false)]             // 租约还没过期
    [InlineData(2, -1, null, null, true)]              // 租约过期了
    [InlineData(2, null, null, -1, false)]             // 刚失败过，没过冷却
    [InlineData(2, null, null, -999, true)]            // 失败已过冷却
    [InlineData(2, null, -1, -1, true)]                // 人工点过恢复，冷却不再拦
    [InlineData(2, null, 999, -1, false)]              // 人工恢复时间在未来，不算
    [InlineData(2, 30, -1, -999, false)]               // 租约优先级最高，压过其余两条
    public void 半开试探判据两侧一致(
        int health, int? leaseOffsetSeconds, int? manualOffsetSeconds, int? failedOffsetSeconds, bool expected)
    {
        var now = new DateTime(2026, 9, 17, 12, 0, 0, DateTimeKind.Utc);
        var cutoff = now.AddSeconds(-CallTracePlanner.HalfOpenAfterSecondsDefault);
        DateTime? At(int? offset) => offset.HasValue ? now.AddSeconds(offset.Value) : null;

        var member = new ModelGroupItem
        {
            HealthStatus = (ModelHealthStatus)health,
            HalfOpenLeaseUntil = At(leaseOffsetSeconds),
            ManualRecoveryAt = At(manualOffsetSeconds),
            LastFailedAt = At(failedOffsetSeconds),
        };
        // 权威侧已收敛到 GatewayCircuitBreakerPolicy（第 80 轮：对外清单也要问同一个问题）。
        // 这里仍从 ModelResolver 那个入口调，是为了连「它真的转发过去了」一起钉住——
        // 直接比 Core 那一份的话，有人把 ModelResolver 改回自带一份也测不出来。
        var authoritative = ModelResolver.IsHalfOpenEligible(member, now, cutoff);
        var mirror = CallTracePlanner.IsHalfOpenProbeCandidate(
            healthStatus: health,
            enabled: true,
            halfOpenLeaseUntil: At(leaseOffsetSeconds),
            manualRecoveryAt: At(manualOffsetSeconds),
            lastFailedAt: At(failedOffsetSeconds),
            nowUtc: now);

        Assert.Equal(expected, authoritative);
        Assert.Equal(authoritative, mirror);
    }

    /// <summary>
    /// 停用的线路不会被拿去试探。
    ///
    /// 运行时这一条写在 Mongo 认领过滤器里而不是纯函数里，所以上面那条对照够不着它；
    /// 漏了它，面板会把一条被管理员停掉的线路报成「可能先试探它」——它永远不会被试探。
    /// </summary>
    [Fact]
    public void 停用的线路不算半开候选()
    {
        var now = new DateTime(2026, 9, 17, 12, 0, 0, DateTimeKind.Utc);
        Assert.False(CallTracePlanner.IsHalfOpenProbeCandidate(
            healthStatus: 2, enabled: false,
            halfOpenLeaseUntil: null, manualRecoveryAt: null, lastFailedAt: null, nowUtc: now));
    }

    /// <summary>
    /// 有半开候选时，结论第一句就要说出来，而且只说「可能」。
    ///
    /// 位置与措辞都是判据的一部分：运行时也是先试探再走常规队列，把这句放到后面等于换了个答案；
    /// 而认领是一次带租约的条件写，谁抢到看竞态、试探失败还会回落，说成确定的下一跳就是编的
    /// （与按权重那一档同一条规矩）。
    /// </summary>
    [Fact]
    public void 半开候选要写进结论且只说可能()
    {
        var all = new[] { Mirror("healthy", 10, 100, 0, true) };
        var withProbe = CallTracePlanner.Conclusion(all, weighted: false, id => id, ["某平台的 x"]);
        var without = CallTracePlanner.Conclusion(all, weighted: false, id => id);

        Assert.StartsWith("有 1 条已摘掉的线路过了冷却期", withProbe);
        Assert.Contains("可能", withProbe);
        Assert.DoesNotContain("可能", without);
        Assert.Contains("会落到 healthy", withProbe);
    }

    /// <summary>不放行的调用方要单独说清，不能混进「不会落到它」里——两者的下一步完全不同。</summary>
    [Fact]
    public void 不放行的调用方单独成一档()
    {
        var verdict = CallTracePlanner.UnnamedVerdict(CallTracePlanner.CallerReach.TrafficRejected, true);
        Assert.Contains("不放行", verdict);
    }

    [Fact]
    public void 最低延迟与均匀轮询结论按真实策略推演()
    {
        var latencyRoutes = new List<CallTracePlanner.RouteCandidate>
        {
            new("route-slow-high-prio", Priority: 10, Weight: 100, HealthStatus: 0, Enabled: true, TargetUsable: true, AvgLatencyMs: 920),
            new("route-fast-low-prio", Priority: 20, Weight: 100, HealthStatus: 0, Enabled: true, TargetUsable: true, AvgLatencyMs: 180),
        };
        var latencyConclusion = CallTracePlanner.ConclusionByStrategy(
            latencyRoutes,
            CallTracePlanner.StrategyLeastLatency,
            id => id);
        Assert.Contains("会落到 route-fast-low-prio", latencyConclusion);
        Assert.Contains("180 ms", latencyConclusion);

        var rrConclusion = CallTracePlanner.ConclusionByStrategy(
            latencyRoutes,
            CallTracePlanner.StrategyRoundRobin,
            id => id);
        Assert.Contains("按均匀轮询分到 2 条线路", rrConclusion);
        Assert.Contains("50%", rrConclusion);
    }
}
