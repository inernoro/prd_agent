using AngleSharp.Html.Parser;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class SiteChoiceTests
{
    private const string Other = """<label><input type="checkbox" name="other">独立</label>""";
    private const string Html = "<p>旧</p>\r\n" + """
        <div><h3>检查项</h3>
        <div><label><input type=checkbox id="one" checked name="old" value="a>b"> 第一</label></div>
        <div><input type='CHECKBOX' checked disabled id='two' value='2' /><label for='two'>第二</label></div>
        </div>
        """ + Other + "<script>const choice='<input type=checkbox>'</script>";

    private static SiteTextChange Patch(SiteChoiceGroup group, string to = "radio") =>
        new(DateTime.UtcNow, group.Offset, null, null, null, Choice: new(group.First, group.Labels.Length, group.Type, to));

    [Fact]
    public void ConvertedGroup_SharesNameKeepsValuesAndAtMostOneChecked_RestoresExactSource()
    {
        var group = Assert.Single(SiteChoices.Read(Html));
        Assert.Equal("检查项", group.Title);
        Assert.Equal(new[] { "第一", "第二" }, group.Labels);
        Assert.Equal(3, group.Total);
        Assert.True(group.RenamesFields);
        var html = SiteTextChanges.Replace(Html, Patch(group), out var detail);
        using var doc = new HtmlParser().ParseDocument(html);
        var radios = doc.QuerySelectorAll("input[type=radio]");
        Assert.Equal(2, radios.Length);
        Assert.Equal("a>b", radios[0].GetAttribute("value"));
        Assert.True(radios[1].HasAttribute("disabled"));
        Assert.True(radios[0].HasAttribute("checked"));
        Assert.False(radios[1].HasAttribute("checked"));
        Assert.NotEmpty(radios[0].GetAttribute("name")!);
        Assert.Equal(radios[0].GetAttribute("name"), radios[1].GetAttribute("name"));
        Assert.EndsWith(Other + "<script>const choice='<input type=checkbox>'</script>", html);
        Assert.Equal("choice", detail.Kind);
        var target = new HostedSiteRevision { Html = html, TextChange = detail };
        var previous = new HostedSiteRevision { Html = Html };
        var restored = SiteTextChanges.RestoreFragment(html.Replace("旧", "新的说明"), target, previous, out var reverse);
        Assert.Equal(Html.Replace("旧", "新的说明"), restored);
        Assert.True(reverse.Undo);
        Assert.Throws<InvalidOperationException>(() =>
            SiteTextChanges.RestoreFragment(html.Replace("disabled", "hidden"), target, previous, out _));
        Assert.Throws<InvalidOperationException>(() =>
            SiteTextChanges.RestoreFragment(html.Replace("第一", ""), target, previous, out _));
        var back = SiteTextChanges.Replace(html, Patch(Assert.Single(SiteChoices.Read(html)), "checkbox"));
        Assert.DoesNotContain("type=\"radio\"", back);
    }

    [Fact]
    public void RadioWithConflictingDefaults_KeepsOnlyTheLastWhenPublishedAsCheckboxes()
    {
        const string html = "<div><label><input type=radio name=a checked>甲</label><label><input type=radio name=a checked>乙</label></div>";
        var source = Assert.Single(SiteChoices.Read(html));
        var updated = SiteTextChanges.Replace(html, Patch(source, "checkbox"));
        var after = Assert.Single(SiteChoices.Read(updated));
        Assert.Equal("checkbox", after.Type);
        Assert.Equal(new[] { 1 }, after.Selected);
    }

    [Fact]
    public void SameLabelsAndNameCollisions_OnlyModifyExactGroup_NoClientMarkup()
    {
        const string set = "<div><label><input type=checkbox>同</label><label><input type=checkbox>同</label></div>";
        var html = set + set + "<input name=map-choice-3>";
        var patch = Patch(SiteChoices.Read(html).Last());
        var edited = SiteTextChanges.Replace(html, patch);
        Assert.StartsWith(set, edited);
        Assert.Contains("name=\"map-choice-3-\"", edited);
        Assert.Throws<InvalidOperationException>(() => SiteTextChanges.Replace(html, patch with { Offset = 0 }));
        Assert.Throws<InvalidOperationException>(() => SiteTextChanges.Replace(html, patch with { Replacement = "<script/>" }));
        Assert.Throws<InvalidOperationException>(() => SiteTextChanges.Replace(html, patch with { Choice = patch.Choice! with { To = "text" } }));
        Assert.Throws<InvalidOperationException>(() => SiteTextChanges.Replace(edited, patch));
    }

    [Theory]
    [InlineData("<label><input type=checkbox>独立</label>")]
    [InlineData("<label><input type=radio name=a>甲</label><label><input type=radio name=b>乙</label>")]
    [InlineData("<input type=checkbox><input type=checkbox>")]
    [InlineData("<form><label><input type=checkbox>甲</label></form><form><label><input type=checkbox>乙</label></form>")]
    [InlineData("<label><input type=checkbox form=a>甲</label><label><input type=checkbox form=b>乙</label>")]
    [InlineData("<label><input type=checkbox>甲</label><label><input type=radio>乙</label>")]
    public void NoSilentReinterpretationOfAmbiguousInputs(string markup)
    {
        Assert.Empty(SiteChoices.Read($"<div>{markup}</div>"));
    }
}
