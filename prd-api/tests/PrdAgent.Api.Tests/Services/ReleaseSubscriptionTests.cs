using PrdAgent.Api.Services.Streaming;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class ReleaseSubscriptionTests
{
    [Fact]
    public void OnlySubscriptionsInTheOutgoingPoolObserveTheNotification()
    {
        var dir = Directory.CreateTempSubdirectory();
        try
        {
            var marker = Path.Combine(dir.FullName, "old");
            var subscription = new ReleaseSubscription(marker);
            var destination = new ReleaseSubscription(Path.Combine(dir.FullName, "new"));
            subscription.ShouldReconnect.ShouldBeFalse();
            File.WriteAllText(marker, "");
            subscription.ShouldReconnect.ShouldBeTrue();
            destination.ShouldReconnect.ShouldBeFalse();

            var afterRollback = new ReleaseSubscription(marker);
            afterRollback.ShouldReconnect.ShouldBeFalse();
            File.SetLastWriteTimeUtc(marker, DateTime.UtcNow.AddMinutes(1));
            afterRollback.ShouldReconnect.ShouldBeTrue();
            destination.ShouldReconnect.ShouldBeFalse();
        }
        finally
        {
            dir.Delete(true);
        }
    }
}
