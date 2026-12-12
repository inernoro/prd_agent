namespace PrdAgent.Core.Models;

public sealed class CdsSsoAccountBinding
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string Scope { get; set; } = "";
    public string LocalAccount { get; set; } = "";
    public List<string> AdditionalAccounts { get; set; } = [];
    public string? PreferredAccount { get; set; }
}
