using MongoDB.Bson.Serialization.Attributes;
using MongoDB.Driver;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services;

[BsonIgnoreExtraElements]
internal sealed class ProjectLessonProgress
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string Scope { get; set; } = "";
    public string UserId { get; set; } = "";
    public string Revision { get; set; } = Guid.NewGuid().ToString("N");
    public string[] History { get; set; } = [];
    public DateTime? UpdatedAt { get; set; }

    // 重置也算一次写入。保留新版本，旧设备不能复活清空前的进度。
    [BsonIgnore] public bool AllowImport => UpdatedAt == null && History.Length == 0;

    internal object ForLearner() => new
    {
        history = History.Select(action => action is "0" or "1" or "2" ? (object)(action[0] - '0') : action).ToArray(),
        revision = Revision,
        allowImport = AllowImport,
        updatedAt = UpdatedAt
    };
}

public sealed class ProjectLessonStore(MongoDbContext database)
{
    private readonly IMongoCollection<ProjectLessonProgress> _collection =
        database.Database.GetCollection<ProjectLessonProgress>("project_lesson_progress");
    private readonly SemaphoreSlim _initializing = new(1, 1);
    private volatile bool _ready;

    // 未开放课程的实例不创建集合，也不在全局启动期间改动索引。
    private async Task EnsureIndexAsync()
    {
        if (_ready) return;
        await _initializing.WaitAsync();
        try
        {
            if (_ready) return;
            var keys = Builders<ProjectLessonProgress>.IndexKeys.Ascending(x => x.Scope).Ascending(x => x.UserId);
            await _collection.Indexes.CreateOneAsync(new CreateIndexModel<ProjectLessonProgress>(keys,
                new CreateIndexOptions { Unique = true, Name = "lesson_account" }), cancellationToken: CancellationToken.None);
            _ready = true;
        }
        finally { _initializing.Release(); }
    }

    internal async Task<ProjectLessonProgress> ReadAsync(string scope, string userId)
    {
        await EnsureIndexAsync();
        var filter = Builders<ProjectLessonProgress>.Filter.Where(x => x.Scope == scope && x.UserId == userId);
        var current = await _collection.Find(filter).FirstOrDefaultAsync();
        if (current != null) return current;

        // 首次打开就分配账号专属修订，避免未作答时换号，两边都拿相同空版本。
        var initial = new ProjectLessonProgress { Scope = scope, UserId = userId };
        try
        {
            await _collection.InsertOneAsync(initial, cancellationToken: CancellationToken.None);
            return initial;
        }
        catch (MongoWriteException e) when (e.WriteError.Category == ServerErrorCategory.DuplicateKey)
        {
            return await _collection.Find(filter).SingleAsync();
        }
    }

    internal async Task<ProjectLessonProgress?> TrySaveAsync(string scope, string userId, string revision, string[] history)
    {
        var update = Builders<ProjectLessonProgress>.Update
            .Set(x => x.History, history)
            .Set(x => x.Revision, Guid.NewGuid().ToString("N"))
            .CurrentDate(x => x.UpdatedAt);
        var match = Builders<ProjectLessonProgress>.Filter.Where(
            x => x.Scope == scope && x.UserId == userId && x.Revision == revision);
        return await _collection.FindOneAndUpdateAsync<ProjectLessonProgress>(match,
            update, new FindOneAndUpdateOptions<ProjectLessonProgress> { ReturnDocument = ReturnDocument.After },
            CancellationToken.None);
    }
}
