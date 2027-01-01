using System.Collections.Concurrent;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Run;

public class RunConcurrencyAndCompatibilityTests
{
    [Fact]
    public async Task InMemoryRunEventStore_ConcurrentAppend_ShouldHaveUniqueMonotonicSeq()
    {
        var store = new InMemoryRunEventStore();
        var runId = "conc-evt-1";
        await store.SetRunAsync(RunKinds.Chat, new RunMeta { RunId = runId, Kind = RunKinds.Chat, Status = RunStatuses.Queued });

        var bag = new ConcurrentBag<long>();
        var tasks = Enumerable.Range(0, 200).Select(async i =>
        {
            var seq = await store.AppendEventAsync(RunKinds.Chat, runId, "message", new { type = "blockDelta", content = $"c{i}" });
            bag.Add(seq);
        });
        await Task.WhenAll(tasks);

        bag.Count.ShouldBe(200);
        bag.Distinct().Count().ShouldBe(200);
        bag.Min().ShouldBe(1);
        bag.Max().ShouldBe(200);

        var evts = await store.GetEventsAsync(RunKinds.Chat, runId, afterSeq: 0, limit: 500);
        evts.Count.ShouldBe(200);
        evts.Select(x => x.Seq).ShouldBe(evts.Select(x => x.Seq).OrderBy(x => x)); // 已排序
    }

    [Fact]
    public async Task InMemoryRunQueue_ConcurrentEnqueueDequeue_ShouldNotLoseItems()
    {
        var q = new InMemoryRunQueue();
        var kind = RunKinds.Chat;

        var ids = Enumerable.Range(0, 200).Select(i => $"r{i}").ToArray();
        await Task.WhenAll(ids.Select(id => q.EnqueueAsync(kind, id)));

        var got = new ConcurrentBag<string>();
        var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        var consumers = Enumerable.Range(0, 8).Select(async _ =>
        {
            while (!cts.IsCancellationRequested)
            {
                var id = await q.DequeueAsync(kind, TimeSpan.FromMilliseconds(50), cts.Token);
                if (id == null) break;
                got.Add(id);
            }
        });
        await Task.WhenAll(consumers);

        got.Count.ShouldBe(200);
        got.Distinct().Count().ShouldBe(200);
    }

    private sealed class StreamingChatService : IChatService
    {
        public async IAsyncEnumerable<ChatStreamEvent> SendMessageAsync(
            string sessionId,
            string content,
            string? resendOfMessageId = null,
            string? promptKey = null,
            string? userId = null,
            List<string>? attachmentIds = null,
            string? runId = null,
            string? fixedUserMessageId = null,
            string? fixedAssistantMessageId = null,
            bool disableGroupContext = false,
            string? systemPromptOverride = null,
            UserRole? answerAsRole = null,
            [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default)
        {
            var mid = fixedAssistantMessageId ?? "a1";
            yield return new ChatStreamEvent { Type = "start", MessageId = mid };
            for (var i = 0; i < 8; i++)
            {
                cancellationToken.ThrowIfCancellationRequested();
                yield return new ChatStreamEvent { Type = "blockDelta", MessageId = mid, BlockId = "b1", BlockKind = "paragraph", Content = $"t{i}\n" };
                await Task.Yield();
            }
            yield return new ChatStreamEvent { Type = "done", MessageId = mid };
        }

        public Task<List<Message>> GetHistoryAsync(string sessionId, int limit = 50) => Task.FromResult(new List<Message>());
        public Task<List<Message>> GetGroupHistoryAsync(string groupId, int limit = 100) => Task.FromResult(new List<Message>());
    }

    // 只在实际落下终态后唤醒断言。内存存储返回可变对象，轮询引用不能证明最终写回。
    private sealed class ObservedStore : IRunEventStore
    {
        private readonly InMemoryRunEventStore _store = new();
        private readonly ConcurrentDictionary<string, TaskCompletionSource> _finished = new();
        public ConcurrentDictionary<string, CancellationToken> Polls { get; } = new();

        private TaskCompletionSource Terminal(string id) =>
            _finished.GetOrAdd(id, _ => new(TaskCreationOptions.RunContinuationsAsynchronously));

        public Task Finished(string id) => Terminal(id).Task;
        public Task<RunMeta?> GetRunAsync(string kind, string runId, CancellationToken ct = default)
            => _store.GetRunAsync(kind, runId, ct);
        public async Task SetRunAsync(string kind, RunMeta meta, TimeSpan? ttl = null, CancellationToken ct = default)
        {
            await _store.SetRunAsync(kind, meta, ttl, ct);
            if (meta.Status is RunStatuses.Done or RunStatuses.Cancelled or RunStatuses.Error)
                Terminal(meta.RunId).TrySetResult();
        }
        public Task<bool> TryMarkCancelRequestedAsync(string kind, string runId, CancellationToken ct = default)
            => _store.TryMarkCancelRequestedAsync(kind, runId, ct);
        public Task<bool> IsCancelRequestedAsync(string kind, string runId, CancellationToken ct = default)
        {
            if (ct.CanBeCanceled) Polls.TryAdd(runId, ct);
            return _store.IsCancelRequestedAsync(kind, runId, ct);
        }
        public Task<long> AppendEventAsync(string kind, string runId, string eventName, object payload,
            TimeSpan? ttl = null, CancellationToken ct = default)
            => _store.AppendEventAsync(kind, runId, eventName, payload, ttl, ct);
        public Task<IReadOnlyList<RunEventRecord>> GetEventsAsync(string kind, string runId, long afterSeq,
            int limit, CancellationToken ct = default)
            => _store.GetEventsAsync(kind, runId, afterSeq, limit, ct);
        public Task<RunSnapshot?> GetSnapshotAsync(string kind, string runId, CancellationToken ct = default)
            => _store.GetSnapshotAsync(kind, runId, ct);
        public Task SetSnapshotAsync(string kind, string runId, RunSnapshot snapshot,
            TimeSpan? ttl = null, CancellationToken ct = default)
            => _store.SetSnapshotAsync(kind, runId, snapshot, ttl, ct);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(2)]
    public async Task ChatRunWorker_MultipleRuns_ParallelCompletion(int workers)
    {
        var store = new ObservedStore();
        var queue = new InMemoryRunQueue();
        using var sp = new ServiceCollection()
            .AddSingleton<IChatService, StreamingChatService>()
            .BuildServiceProvider();

        var runIds = Enumerable.Range(0, 6).Select(i => $"multi-{i}").ToArray();
        foreach (var id in runIds)
        {
            await store.SetRunAsync(RunKinds.Chat, new RunMeta
            {
                RunId = id,
                Kind = RunKinds.Chat,
                Status = RunStatuses.Queued,
                AssistantMessageId = $"assist-{id}",
                UserMessageId = $"user-{id}",
                InputJson = JsonSerializer.Serialize(new { sessionId = "s1", content = "hi", userId = "u1", promptKey = (string?)null, attachmentIds = Array.Empty<string>() })
            });
            await queue.EnqueueAsync(RunKinds.Chat, id);
        }

        // 保留原有 3 秒时限，覆盖单消费者顺序处理和两个消费者并发处理。
        var group = Enumerable.Range(0, workers).Select(_ => new ChatRunWorker(
            sp.GetRequiredService<IServiceScopeFactory>(), queue, store, NullLogger<ChatRunWorker>.Instance)).ToList();
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(4));
        try
        {
            foreach (var worker in group) await worker.StartAsync(cts.Token);
            await Task.WhenAll(runIds.Select(store.Finished)).WaitAsync(TimeSpan.FromSeconds(3), cts.Token);

            foreach (var id in runIds)
            {
                var meta = await store.GetRunAsync(RunKinds.Chat, id, cts.Token);
                meta.ShouldNotBeNull();
                meta!.Status.ShouldBe(RunStatuses.Done);
                var snap = await store.GetSnapshotAsync(RunKinds.Chat, id, cts.Token);
                snap.ShouldNotBeNull();
                snap.Seq.ShouldBe(meta.LastSeq);
                var events = await store.GetEventsAsync(RunKinds.Chat, id, 0, 20, cts.Token);
                events.Count.ShouldBe(10); // 开始、8 段、完成
                events.Select(e => e.Seq).ShouldBe(Enumerable.Range(1, 10).Select(i => (long)i));
                store.Polls[id].IsCancellationRequested.ShouldBeTrue();
            }
        }
        finally
        {
            foreach (var worker in group)
            {
                await worker.StopAsync(CancellationToken.None);
                worker.Dispose();
            }
        }
    }

    [Fact]
    public async Task ChatRunWorker_InputJson_WithFutureFields_ShouldStillRun()
    {
        var services = new ServiceCollection();
        services.AddSingleton<IRunEventStore, InMemoryRunEventStore>();
        services.AddSingleton<IRunQueue, InMemoryRunQueue>();
        services.AddSingleton<IChatService, StreamingChatService>();
        var sp = services.BuildServiceProvider();

        var store = sp.GetRequiredService<IRunEventStore>();
        var queue = sp.GetRequiredService<IRunQueue>();

        // 未来字段：extra、platformId/modelId、unknownNested，兼容忽略
        var inputJson = JsonSerializer.Serialize(new
        {
            sessionId = "s1",
            content = "hi",
            userId = "u1",
            promptKey = (string?)null,
            attachmentIds = new object?[] { "a1", 123, null, " " }, // 非法项应被忽略
            platformId = "p1",
            modelId = "m1",
            extra = new { foo = "bar" },
            unknownNested = new[] { new { k = "v" } }
        });

        var runId = "compat-1";
        await store.SetRunAsync(RunKinds.Chat, new RunMeta
        {
            RunId = runId,
            Kind = RunKinds.Chat,
            Status = RunStatuses.Queued,
            AssistantMessageId = "assist-1",
            UserMessageId = "user-1",
            InputJson = inputJson
        });
        await queue.EnqueueAsync(RunKinds.Chat, runId);

        var worker = new ChatRunWorker(sp.GetRequiredService<IServiceScopeFactory>(), queue, store, NullLogger<ChatRunWorker>.Instance);
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        await worker.StartAsync(cts.Token);

        var until = DateTime.UtcNow.AddSeconds(2);
        while (DateTime.UtcNow < until)
        {
            var meta = await store.GetRunAsync(RunKinds.Chat, runId, cts.Token);
            if (meta?.Status == RunStatuses.Done) break;
            await Task.Delay(30, cts.Token);
        }

        var final = await store.GetRunAsync(RunKinds.Chat, runId, cts.Token);
        final.ShouldNotBeNull();
        final!.Status.ShouldBe(RunStatuses.Done);

        await worker.StopAsync(CancellationToken.None);
    }

    [Fact]
    public async Task ChatRunWorker_InputJson_Invalid_ShouldMarkError()
    {
        var services = new ServiceCollection();
        services.AddSingleton<IRunEventStore, InMemoryRunEventStore>();
        services.AddSingleton<IRunQueue, InMemoryRunQueue>();
        services.AddSingleton<IChatService, StreamingChatService>();
        var sp = services.BuildServiceProvider();

        var store = sp.GetRequiredService<IRunEventStore>();
        var queue = sp.GetRequiredService<IRunQueue>();

        var runId = "invalid-1";
        await store.SetRunAsync(RunKinds.Chat, new RunMeta
        {
            RunId = runId,
            Kind = RunKinds.Chat,
            Status = RunStatuses.Queued,
            AssistantMessageId = "assist-1",
            UserMessageId = "user-1",
            InputJson = "{\"sessionId\":\"\",\"content\":\"\"}" // 无效
        });
        await queue.EnqueueAsync(RunKinds.Chat, runId);

        var worker = new ChatRunWorker(sp.GetRequiredService<IServiceScopeFactory>(), queue, store, NullLogger<ChatRunWorker>.Instance);
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        await worker.StartAsync(cts.Token);

        var until = DateTime.UtcNow.AddSeconds(1);
        while (DateTime.UtcNow < until)
        {
            var meta = await store.GetRunAsync(RunKinds.Chat, runId, cts.Token);
            if (meta?.Status == RunStatuses.Error) break;
            await Task.Delay(30, cts.Token);
        }

        var final = await store.GetRunAsync(RunKinds.Chat, runId, cts.Token);
        final.ShouldNotBeNull();
        final!.Status.ShouldBe(RunStatuses.Error);

        await worker.StopAsync(CancellationToken.None);
    }
}


