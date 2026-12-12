using System.Text;
using System.Runtime.CompilerServices;
using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Helpers;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;
using Xunit;

namespace PrdAgent.Api.Tests;

[Trait("Category", "Integration")]
public class ReviewAssessmentRecoveryTests
{
    [Fact]
    public async Task InterruptedAssessment_CanResumeWithoutScoringSavedRowsAgain()
    {
        var port = int.TryParse(Environment.GetEnvironmentVariable("REVIEW_ASSESSMENT_TEST_MONGO_PORT"), out var configured)
            ? configured : 27017;
        var connection = $"mongodb://127.0.0.1:{port}/?serverSelectionTimeoutMS=3000";
        var database = $"review_assessment_test_{Guid.NewGuid():N}";
        var db = new MongoDbContext(connection, database);
        using var services = new ServiceCollection()
            .AddSingleton(Mock.Of<IHostApplicationLifetime>())
            .AddSingleton(Mock.Of<ITaskExecutionCoordinator>())
            .BuildServiceProvider();
        var gateway = new Mock<ILlmGateway>(MockBehavior.Strict);
        var requestStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseModel = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        gateway.Setup(x => x.StreamAsync(It.IsAny<GatewayRequest>(), It.IsAny<CancellationToken>()))
            .Returns((GatewayRequest _, CancellationToken ct) => CompletePendingAsync(
                requestStarted, releaseModel, RequirementFactorCatalog.All[0].Key, ct));

        var run = new RequirementAssessmentRun
        {
            OwnerUserId = "owner",
            Title = "恢复评估",
            MappingRefined = true,
            Headers = ["需求名称"],
            Rows = [["已保存条目"], ["未完成条目"]],
            Status = RequirementAssessmentStatuses.Running,
            StartedAt = DateTime.UtcNow.AddDays(-1),
            ScoredCount = 1,
            ItemCount = 2,
        };
        var saved = new RequirementAssessmentItem
        {
            RunId = run.Id, RowIndex = 1, Name = "已保存条目",
            Status = RequirementItemStatuses.Scored, Conclusion = "原有评估结论",
        };
        var owner = Controller("owner", db, gateway.Object, services);

        try
        {
            await db.RequirementAssessmentRuns.InsertOneAsync(run);
            await db.RequirementAssessmentItems.InsertOneAsync(saved);

            var before = Assert.IsType<OkObjectResult>(await owner.GetRun(run.Id, CancellationToken.None));
            using var snapshot = JsonDocument.Parse(JsonSerializer.Serialize(before.Value));
            var view = snapshot.RootElement.GetProperty("Data").GetProperty("run");
            Assert.Equal("Error", view.GetProperty("Status").GetString());
            Assert.Contains("已评分条目会保留", view.GetProperty("ErrorMessage").GetString());
            Assert.Equal(403, Assert.IsType<ObjectResult>(await Controller("other", db, gateway.Object, services)
                .RerunAssessment(run.Id, CancellationToken.None)).StatusCode);
            Assert.IsType<OkObjectResult>(await owner.RerunAssessment(run.Id, CancellationToken.None));

            var execution = owner.StreamAssessment(run.Id, CancellationToken.None);
            try
            {
                await requestStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
                Assert.IsType<BadRequestObjectResult>(await owner.RerunAssessment(run.Id, CancellationToken.None));
                await Controller("owner", db, gateway.Object, services)
                    .StreamAssessment(run.Id, CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(10));
            }
            finally
            {
                releaseModel.TrySetResult();
                await execution.WaitAsync(TimeSpan.FromSeconds(15));
            }

            var completed = await db.RequirementAssessmentRuns.Find(x => x.Id == run.Id).SingleAsync();
            var items = await db.RequirementAssessmentItems.Find(x => x.RunId == run.Id).SortBy(x => x.RowIndex).ToListAsync();
            Assert.Equal(RequirementAssessmentStatuses.Done, completed.Status);
            Assert.Equal(2, completed.ScoredCount);
            Assert.Equal("原有评估结论", items[0].Conclusion);
            Assert.Equal("续评完成", items[1].Conclusion);
            gateway.Verify(x => x.StreamAsync(It.IsAny<GatewayRequest>(), It.IsAny<CancellationToken>()), Times.Once);
        }
        finally
        {
            await new MongoClient(connection).DropDatabaseAsync(database);
        }
    }

    [Fact]
    public async Task ExpiredExecution_CannotWriteScoresOrRankingAfterAnotherAttemptTakesOver()
    {
        var port = int.TryParse(Environment.GetEnvironmentVariable("REVIEW_ASSESSMENT_TEST_MONGO_PORT"), out var configured)
            ? configured : 27017;
        var connection = $"mongodb://127.0.0.1:{port}/?serverSelectionTimeoutMS=3000";
        var database = $"review_assessment_race_test_{Guid.NewGuid():N}";
        var db = new MongoDbContext(connection, database);
        using var services = new ServiceCollection()
            .AddSingleton(Mock.Of<IHostApplicationLifetime>())
            .AddSingleton(Mock.Of<ITaskExecutionCoordinator>())
            .BuildServiceProvider();
        var gateway = new Mock<ILlmGateway>(MockBehavior.Strict);
        var oldStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var oldMayFinish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var retryStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var retryMayFinish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var factor = RequirementFactorCatalog.All[0].Key;
        var modelCalls = 0;
        gateway.Setup(x => x.StreamAsync(It.IsAny<GatewayRequest>(), It.IsAny<CancellationToken>()))
            .Returns((GatewayRequest _, CancellationToken ct) => Interlocked.Increment(ref modelCalls) == 1
                ? CompletePendingAsync(oldStarted, oldMayFinish, factor, ct, "旧执行者迟到")
                : CompletePendingAsync(retryStarted, retryMayFinish, factor, ct, "新执行者结果"));

        var run = new RequirementAssessmentRun
        {
            OwnerUserId = "owner", Title = "接管运行", MappingRefined = true,
            Status = RequirementAssessmentStatuses.Queued, ScoredCount = 1, ItemCount = 2,
        };
        var saved = new RequirementAssessmentItem
        {
            RunId = run.Id, RowIndex = 1, Name = "已保存条目", Priority = 9,
            Status = RequirementItemStatuses.Scored, Conclusion = "原有评估结论",
        };
        var pending = new RequirementAssessmentItem { RunId = run.Id, RowIndex = 2, Name = "未完成条目" };
        Task? old = null;
        Task? retry = null;

        try
        {
            await db.RequirementAssessmentRuns.InsertOneAsync(run);
            await db.RequirementAssessmentItems.InsertManyAsync([saved, pending]);
            var previousOwner = Controller("owner", db, gateway.Object, services);
            old = previousOwner.StreamAssessment(run.Id, CancellationToken.None);
            await oldStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
            // 只推进数据库中的失效时间，让旧执行者继续运行，模拟进程卡住后恢复。
            await db.RequirementAssessmentRuns.UpdateOneAsync(x => x.Id == run.Id,
                Builders<RequirementAssessmentRun>.Update.Set(x => x.StartedAt, DateTime.UtcNow.AddDays(-1)));
            var owner = Controller("owner", db, gateway.Object, services);
            Assert.IsType<OkObjectResult>(await owner.RerunAssessment(run.Id, CancellationToken.None));
            retry = owner.StreamAssessment(run.Id, CancellationToken.None);
            await retryStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));

            oldMayFinish.TrySetResult();
            await old.WaitAsync(TimeSpan.FromSeconds(10));
            var previousEvents = Encoding.UTF8.GetString(((MemoryStream)previousOwner.Response.Body).ToArray());
            Assert.DoesNotContain("event: error", previousEvents);
            Assert.Equal(RequirementItemStatuses.Pending,
                (await db.RequirementAssessmentItems.Find(x => x.Id == pending.Id).SingleAsync()).Status);
            Assert.Equal(9, (await db.RequirementAssessmentItems.Find(x => x.Id == saved.Id).SingleAsync()).Priority);

            retryMayFinish.TrySetResult();
            await retry.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal("新执行者结果",
                (await db.RequirementAssessmentItems.Find(x => x.Id == pending.Id).SingleAsync()).Conclusion);
            Assert.Equal(RequirementAssessmentStatuses.Done,
                (await db.RequirementAssessmentRuns.Find(x => x.Id == run.Id).SingleAsync()).Status);
        }
        finally
        {
            oldMayFinish.TrySetResult();
            retryMayFinish.TrySetResult();
            try
            {
                await Task.WhenAll(old ?? Task.CompletedTask, retry ?? Task.CompletedTask).WaitAsync(TimeSpan.FromSeconds(10));
            }
            finally
            {
                await new MongoClient(connection).DropDatabaseAsync(database);
            }
        }
    }


    private static ReviewAssessmentController Controller(
        string user, MongoDbContext db, ILlmGateway gateway, IServiceProvider services)
    {
        var http = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", user)], "test")),
            RequestServices = services,
        };
        http.Response.Body = new MemoryStream();
        return new ReviewAssessmentController(db, gateway, Mock.Of<IRequirementExcelParser>(),
            new LLMRequestContextAccessor(), NullLogger<ReviewAssessmentController>.Instance)
        {
            ControllerContext = new ControllerContext { HttpContext = http },
        };
    }

    private static async IAsyncEnumerable<GatewayStreamChunk> CompletePendingAsync(
        TaskCompletionSource started, TaskCompletionSource release, string factor,
        [EnumeratorCancellation] CancellationToken ct, string conclusion = "续评完成")
    {
        started.TrySetResult();
        await release.Task.WaitAsync(ct);
        yield return GatewayStreamChunk.Text(JsonSerializer.Serialize(new
        {
            items = new[]
            {
                new { row = 2, conclusion, factors = new Dictionary<string, object>
                {
                    [factor] = new { score = 5, hasEvidence = false },
                } },
            },
        }));
    }
}
