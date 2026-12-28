namespace PrdAgent.GatewayTransport;

/// <summary>fal 分层按端点选型。线路别名和价格均不参与型号判定。</summary>
public static class FalImageLayeringProtocol
{
    // https://fal.ai/models/fal-ai/qwen-image-layered/api
    // https://fal.ai/docs/documentation/model-apis/inference/synchronous
    public const string Model = "fal-ai/qwen-image-layered";
    public const string TransformerType = "fal-image-layered";
    public const string Origin = "https://fal.run";
    public const string TargetUrl = Origin + "/" + Model;

    public static string SentModel(Uri? target) =>
        target is { IsAbsoluteUri: true, Scheme: "https", IsDefaultPort: true, UserInfo: "" }
        && target.Host is "fal.run" or "queue.fal.run"
        && target.AbsolutePath.TrimEnd('/') == "/" + Model ? Model : string.Empty;
}
