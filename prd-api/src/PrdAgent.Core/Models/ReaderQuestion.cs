using System.Security.Cryptography;
using System.Text;

namespace PrdAgent.Core.Models;

/// <summary>编辑者自己的试问。独立存放，不随文档、站点或分享链接序列化。</summary>
public sealed class ReaderQuestion
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string UserId { get; set; } = "";
    public string Scope { get; set; } = "";
    public string Question { get; set; } = "";
    public string Key { get; set; } = "";
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;

    public static string KeyFor(string text) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(
        string.Join(" ", text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)))));
}
