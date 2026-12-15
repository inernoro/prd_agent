using System.Security.Cryptography;
using System.Text;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.GatewayTransport;

namespace PrdAgent.LlmGw.Auth;

public static class MapSsoTicketStore
{
    public const string Purpose = "map-console-login";
    public const string Audience = "llmgw-console";

    public static string HashCode(string code) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(code))).ToLowerInvariant();

    public static async Task<BsonDocument?> TryClaimAsync(
        IMongoCollection<BsonDocument> tickets,
        string code,
        DateTime now,
        CancellationToken cancellationToken = default,
        string? preview = null)
    {
        var f = Builders<BsonDocument>.Filter;
        var purpose = f.Eq("Purpose", Purpose) & f.Exists(MapPreviewGrant.SessionField, false);
        if (preview is not null)
        {
            purpose |= f.Eq("Purpose", MapPreviewGrant.Purpose) & f.Eq(MapPreviewGrant.PreviewField, preview)
                & f.Eq("MapIsRoot", false) & f.Gt(MapPreviewGrant.ExpiryField, now);
        }
        return await tickets.FindOneAndUpdateAsync(
            Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("CodeHash", HashCode(code)),
                purpose,
                Builders<BsonDocument>.Filter.Eq("Audience", Audience),
                Builders<BsonDocument>.Filter.Eq("MapRole", "ADMIN"),
                Builders<BsonDocument>.Filter.Eq("State", "issued"),
                Builders<BsonDocument>.Filter.Gt("ExpiresAt", now)),
            Builders<BsonDocument>.Update
                .Set("State", "claimed")
                .Set("ConsumedAt", now),
            new FindOneAndUpdateOptions<BsonDocument, BsonDocument> { ReturnDocument = ReturnDocument.After },
            cancellationToken);
    }

    public static bool TryReadGrant(BsonDocument ticket, string? preview, DateTime now, out MapPreviewGrant? grant)
    {
        grant = null;
        if (ticket.GetValue("Purpose", BsonNull.Value) is not BsonString purpose) return false;
        if (purpose.Value == Purpose)
            return !ticket.Contains(MapPreviewGrant.SessionField);
        if (preview is null || purpose.Value != MapPreviewGrant.Purpose
            || ticket.GetValue(MapPreviewGrant.PreviewField, BsonNull.Value) is not BsonString source || source.Value != preview
            || ticket.GetValue("MapIsRoot", BsonNull.Value) != BsonBoolean.False
            || ticket.GetValue(MapPreviewGrant.SessionField, BsonNull.Value) is not BsonString id
            || !Guid.TryParseExact(id.Value, "N", out _)
            || ticket.GetValue(MapPreviewGrant.ExpiryField, BsonNull.Value) is not BsonDateTime expiry
            || expiry.ToUniversalTime() <= now) return false;
        grant = new MapPreviewGrant(id.Value, preview, expiry.ToUniversalTime());
        return true;
    }

    // 只查本预览 MAP 已兑换且未撤销的记录是否存在，不读取委托密文或 CDS 凭据。
    public static Task<bool> IsSourceActiveAsync(IMongoDatabase map, string id, DateTime now, CancellationToken ct)
    {
        var f = Builders<BsonDocument>.Filter;
        return map.GetCollection<BsonDocument>("cds_sso_sessions")
            .Find(f.Eq("_id", id) & f.Eq("Redeemed", true) & f.Gt("ExpiresAt", now))
            .Project(Builders<BsonDocument>.Projection.Include("_id")).AnyAsync(ct);
    }
}
