using PrdAgent.Api.Services.ProductAgent;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class ProductVersionOptionalReviewParsingTests
{
    private const string Sources = "【【石湾酒业】活动异常数据多维度监测预警】\nhttps://www.tapd.cn/tapd_fe/64054517/story/detail/1164054517001007046\n【【登康】智能营销-数据统计-店铺开箱统计中新增搜索及导出字段】\nhttps://www.tapd.cn/tapd_fe/64054517/story/detail/1164054517001007422";

    [Theory]
    [InlineData("\n")]
    [InlineData(" ")]
    public void SourceIsPreservedAndBothTapdTitlesAndUrlsAreExtractedSeparately(string separator)
    {
        var details = Sources.Replace("\n", separator);
        var text = string.Join(separator, new[] {
            "【【版本立项】（预申请）", "项目类别：非定制", "版本类别：小版本",
            "是否需要UI设计：否", "是否属于AI\u00a0POC项目：是", "需求来源：", details,
            "产品立项方案名称：智能营销T3.1.29（预）", "计划立项时间：2026.12.28", "】",
        });
        var parsed = ProductVersionNoticeParser.Parse(text, "internal");
        Assert.Equal(details, parsed.DemandSource);
        Assert.Equal(Sources, parsed.RequirementDescription);
        Assert.Equal("智能营销T3.1.29（预）", parsed.PlanName);
        Assert.Equal(new DateTime(2026, 12, 28), parsed.PlannedProjectAt);
        Assert.True(parsed.IsAiPoc);
        Assert.False(parsed.NeedUiDesign);
    }

    [Theory]
    [InlineData("内部", "内部")]
    [InlineData("客户反馈", "客户反馈")]
    [InlineData("https://tapd.cn.example.com/story/1", "https://tapd.cn.example.com/story/1")]
    public void ManualSourceIsPreservedAndLookalikeHostIsNotTapd(string source, string expected)
    {
        var parsed = ProductVersionNoticeParser.Parse("需求来源：" + source + "\n产品立项方案名称：方案", "internal");
        Assert.Equal(expected, parsed.DemandSource);
        Assert.Null(parsed.RequirementDescription);
    }
}
