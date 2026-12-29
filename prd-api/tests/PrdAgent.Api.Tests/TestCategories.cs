namespace PrdAgent.Api.Tests;

/// <summary>
/// 测试分类常量
/// </summary>
/// <remarks>
/// 常规回归使用 Category!=Integration&amp;Category!=Manual。
/// 需要真实 MongoDB 或 FFmpeg 的测试标为 Integration。仅依赖 CI 隔离服务、
/// 不访问外部账号或付费接口的用例另加 [Trait("CIService", "MongoDB")] 或
/// [Trait("CIService", "FFmpeg")]，由 CI 按测试全名运行。混合测试类按方法标注。
/// </remarks>
public static class TestCategories
{
    /// <summary>
    /// 依赖真实服务或媒体工具的集成测试
    /// </summary>
    public const string Integration = "Integration";

    /// <summary>
    /// 手动测试 - 耗时压力测试、矩阵渲染、批量数据等，仅本地手动运行
    /// </summary>
    public const string Manual = "Manual";
}
