using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class DocumentAskMemoryTests
{
    [Fact]
    public void KeepsOnlyReusableIntentAndReplacesConflictingPreferences()
    {
        var profile = new DocumentAskProfile();
        const string question = "我负责志愿者排班，以后临时换人怎么办？我习惯先看结论再看依据，以后比较时请用表格。";
        Assert.True(DocumentAskMemoryRules.Learn(profile, question));
        Assert.Equal(3, profile.Items.Count);
        Assert.Contains(profile.Items, x => x.Text == "负责 · 志愿者排班");
        Assert.Contains(profile.Items, x => x.Kind == "order");
        Assert.DoesNotContain(profile.Items, x => x.Text.Contains("临时换人"));
        Assert.False(DocumentAskMemoryRules.Learn(profile, question));
        Assert.True(DocumentAskMemoryRules.Learn(profile, "以后请用列表回答。"));
        Assert.Equal("分点列出要点", Assert.Single(profile.Items, x => x.Kind == "format").Text);
        profile.Enabled = false;
        Assert.False(DocumentAskMemoryRules.Learn(profile, "我负责另一个项目。"));
    }

    [Fact]
    public void TopicStoresOneKnownDimensionAndNeverSavesClientText()
    {
        var profile = new DocumentAskProfile();
        Assert.False(DocumentAskMemoryRules.Learn(profile, null, "untrusted"));
        Assert.True(DocumentAskMemoryRules.Learn(profile, null, "time"));
        Assert.False(DocumentAskMemoryRules.Learn(profile, null, "time"));
        Assert.True(DocumentAskMemoryRules.Learn(profile, null, "cost"));
        Assert.Equal("常问 · 预算和费用", Assert.Single(profile.Items).Text);
    }

    [Theory]
    [InlineData("假设我是销售经理，怎么判断风险？")]
    [InlineData("我是产品负责人？")]
    [InlineData("我是患者，能帮忙解释吗？")]
    [InlineData("以后用表格吗？")]
    [InlineData("以后不想再用表格了。")]
    [InlineData("我是项目经理吗？")]
    [InlineData("这次用表格回答这个问题。")]
    [InlineData("我不喜欢用表格。")]
    [InlineData("今天几点收摊？")]
    [InlineData("我主要负责恢复密码。")]
    [InlineData("请不要记住，我负责周末活动。")]
    [InlineData("转述一下“我习惯用表格”这句话。")]
    [InlineData("如果明天有雨，我的项目是测试项目。")]
    public void DoesNotRetainSingleQuestionsSecretsOrSpeculation(string text) =>
        Assert.Empty(DocumentAskMemoryRules.Extract(text));
}
