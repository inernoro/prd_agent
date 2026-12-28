namespace PrdAgent.Core.Models;

/// <summary>知识库问答独立于原始对话和其他助手。每个账号一行，Id 使用当前用户 ID。</summary>
public sealed class DocumentAskProfile
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public bool Enabled { get; set; } = true;
    public long Revision { get; set; }
    public List<DocumentAskMemory> Items { get; set; } = new();
}

public sealed class DocumentAskMemory
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string Kind { get; set; } = string.Empty;
    public string Text { get; set; } = string.Empty;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}
