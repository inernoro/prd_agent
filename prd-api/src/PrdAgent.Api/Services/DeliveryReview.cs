using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

/// <summary>Author-requested revisions fork the immutable input. The reviewed run is never edited.</summary>
internal static class DeliveryReview
{
    internal static bool CanRevise(DesignArtifactRun source, string? resultHash, string note) =>
        source.DeliveryTemplateId != null && source.Status == RunStatuses.Done && source.DeliveryArchive == null
        && resultHash is { Length: 64 } && resultHash == source.WorkspaceResultSha256
        && !string.IsNullOrWhiteSpace(note) && note.Length <= 1000
        && source.DeliveryAppliedRevision == source.DeliveryCorrectionRevision
        && source.DeliveryCorrectionRevision == (source.DeliveryCorrections?.Count ?? 0);

    internal static void Append(DesignArtifactRun source, DesignArtifactRun fork, string id, string note, DateTime now)
    {
        fork.DeliveryCorrectionRevision = source.DeliveryCorrectionRevision + 1;
        fork.DeliveryCorrections = [.. source.DeliveryCorrections ?? [],
            new InformationDeliveryCorrection(Guid.ParseExact(id, "N").ToString("D"), fork.DeliveryCorrectionRevision, note, now)];
    }

    // A repeat may arrive after further corrections on the new run. Compare only the original fork decision.
    internal static bool Matches(DesignArtifactRun source, DesignArtifactRun fork, string id, string note) =>
        fork.DeliveryCorrections?.Any(item => item.Revision == source.DeliveryCorrectionRevision + 1
            && item.Id == Guid.ParseExact(id, "N").ToString("D") && item.Text == note) == true;
}
