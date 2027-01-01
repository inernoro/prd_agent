using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using Xunit;

namespace PrdAgent.Api.Tests;

public class TaskTreeExtractStopTests
{
    [Theory]
    [Trait("Category", "Integration")]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task StopBeforeCommit_DoesNotCreateANodeEvenWhenGatewayReturnsLate(bool stop, bool throws)
    {
        var connection = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION") ?? "mongodb://127.0.0.1:27017";
        var database = $"task_tree_extract_test_{Guid.NewGuid():N}";
        var db = new MongoDbContext(connection, database);
        using var request = new CancellationTokenSource();
        var gateway = new Mock<ILlmGateway>();
        gateway.Setup(g => g.StreamAsync(It.IsAny<GatewayRequest>(), request.Token)).Returns(Respond());
        async IAsyncEnumerable<GatewayStreamChunk> Respond()
        {
            await Task.Yield();
            if (stop) request.Cancel();
            if (throws) request.Token.ThrowIfCancellationRequested();
            yield return GatewayStreamChunk.Text("""{"title":"整理本周进度","status":"planned"}""");
        }

        using var body = new MemoryStream();
        var http = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "author")], "test")),
            RequestAborted = request.Token
        };
        http.Response.Body = body;
        var controller = new TaskTreeController(db, gateway.Object, NullLogger<TaskTreeController>.Instance)
        {
            ControllerContext = new ControllerContext { HttpContext = http }
        };
        var tree = new TaskTree { OwnerId = "author", Title = "测试计划" };
        try
        {
            await db.TaskTrees.InsertOneAsync(tree);
            await controller.ExtractNode(tree.Id, new ExtractTaskRequest { Text = "本周梳理项目进度" });
            gateway.Verify(g => g.StreamAsync(It.IsAny<GatewayRequest>(), request.Token), Times.Once);
            var actual = await db.TaskTrees.Find(t => t.Id == tree.Id).SingleAsync();
            Assert.Equal(stop ? 0 : 1, actual.NodeCount);
            Assert.Equal(actual.NodeCount, await db.TaskNodes.CountDocumentsAsync(n => n.TreeId == tree.Id));
            var events = System.Text.Encoding.UTF8.GetString(body.ToArray());
            if (stop) Assert.DoesNotContain("event: node", events);
            else Assert.Contains("event: node", events);
        }
        finally
        {
            await new MongoClient(connection).DropDatabaseAsync(database);
        }
    }
}
