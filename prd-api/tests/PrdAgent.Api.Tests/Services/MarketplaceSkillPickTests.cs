using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.MarketplaceSkills;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public class MarketplaceSkillPickTests
{
    [Theory]
    [InlineData("  新人第一周\n就用得上 ", "新人第一周 就用得上")]
    [InlineData("", null)]
    [InlineData("   ", null)]
    [InlineData(null, null)]
    public void 理由收成一行且不能为空(string? input, string? expected)
        => MarketplaceSkillPick.NormalizeReason(input).ShouldBe(expected);

    [Fact]
    public void 理由超过上限不收()
    {
        MarketplaceSkillPick.NormalizeReason(new string('好', MarketplaceSkillPick.ReasonMaxChars)).ShouldNotBeNull();
        MarketplaceSkillPick.NormalizeReason(new string('好', MarketplaceSkillPick.ReasonMaxChars + 1)).ShouldBeNull();
    }

    [Fact]
    public async Task 没写理由时在访问数据库之前就拒绝()
    {
        var controller = new MarketplaceSkillsController(null!, null!, null!, null!, new SkillZipMetadataExtractor(), null!, null!, null!, null!);
        var result = await controller.Pick("any", new MarketplaceSkillsController.PickSkillRequest { Reason = " " }, CancellationToken.None);
        result.ShouldBeOfType<BadRequestObjectResult>().Value.ShouldBeOfType<ApiResponse<object>>().Error!.Code.ShouldBe("INVALID_REASON");
    }
}
