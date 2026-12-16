using MongoDB.Bson;

namespace PrdAgent.GatewayTransport;

/// <summary>CDS 预览专用。旧网关不认识这个用途，不能将它兑换成普通 MAP 长会话。</summary>
public sealed record MapPreviewGrant(string SessionId, string Preview, DateTime ExpiresAt)
{
    public const string Purpose = "map-cds-preview-console-v2";
    public const string SessionField = "SourceSessionId";
    public const string PreviewField = "SourcePreview";
    public const string ExpiryField = "SourceExpiresAt";
    public const string CheckField = "SourceCheck";
    public const string CheckPath = "/api/v1/auth/cds/gateway-check";
    // The browser gets only this lookup key. The private check remains in the ticket collection.
    public string TicketId { get; init; } = Guid.NewGuid().ToString("N");

    public static string? Scope(string? project, string? url) =>
        !string.IsNullOrWhiteSpace(project) && Uri.TryCreate(url, UriKind.Absolute, out var uri)
        && uri.Scheme == Uri.UriSchemeHttps && uri.UserInfo.Length == 0
            ? $"{project}|{uri.GetLeftPart(UriPartial.Authority)}" : null;

    public void ApplyTo(BsonDocument ticket)
    {
        ticket["_id"] = TicketId;
        ticket["Purpose"] = Purpose;
        ticket[SessionField] = SessionId;
        ticket[PreviewField] = Preview;
        ticket[ExpiryField] = ExpiresAt;
        if (ticket["ExpiresAt"].ToUniversalTime() > ExpiresAt)
            ticket["ExpiresAt"] = ExpiresAt;
    }
}
