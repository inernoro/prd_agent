using PrdAgent.Core.Models;

namespace PrdAgent.Core.Services;

/// <summary>已核对的豆包音色与资源契约。只描述能力，不创建路由、授予权限或选择默认模型。</summary>
public static class DoubaoSpeech
{
    public const string Xiaohe2 = "zh_female_xiaohe_uranus_bigtts";
    public const string Xiaohe3 = "multi_female_xiaohe_taiwan_v3_uranus_bigtts";
    public const string Resource2 = "seed-tts-2.0";
    public const string Resource3 = "volc.seedtts3.default";
    public const string Endpoint3 = "https://voice.cn-beijing.volces.com/api/v3/text-to-speech";
    public const string Xiaohe3Url = Endpoint3 + "/" + Xiaohe3 + "/streaming";
    public const string Model3 = "doubao-seed-tts-3.0";

    // serving 只向 MAP 返回已核对的公开能力枚举，不序列化认证方式、密钥或转换器配置。
    public static string? RouteContract(string? type, Dictionary<string, object>? config, string? scheme, string? url)
    {
        if (type != "doubao-tts") return null;
        var resource = config?.GetValueOrDefault("resourceId")?.ToString()?.Trim();
        return resource switch
        {
            Resource2 => Resource2,
            Resource3 when scheme?.ToLowerInvariant() is "xapikey" or "x-api-key" &&
                url?.TrimEnd('/') is Endpoint3 or Xiaohe3Url => Resource3,
            Resource3 => "unavailable",
            _ => null,
        };
    }

    public static bool SupportsDirections(string id) => id is Xiaohe2 or Xiaohe3;
    // 由语音模型理解原文的转折与停顿。只提供表演方向，避免用一个情绪标签覆盖整段对白。
    internal static string DirectionFor(string text)
    {
        var directions = new List<string> { "像在和一个人说话，随句意和标点自然变化，停顿连贯。" };
        bool Has(params string[] cues) => cues.Any(cue => text.Contains(cue, StringComparison.Ordinal));
        var question = Has("？", "?");
        var steps = Has("步骤", "第一步", "接下来", "首先", "然后", "点击", "按下", "重试", "依次", "操作", "教程", "扫描", "打开")
            || Has("先") && Has("再", "然后") || Has("第一次") && Has("第二次");
        var surprise = Has("惊喜", "生日快乐", "原来", "竟然", "居然", "没想到", "猜猜", "揭晓");
        if (steps) directions.Add("像在身边耐心演示，动作和数字读清，步骤之间稍停。");
        if (question) directions.Add("问句带出真实疑问，问完留半拍，接着自然落回陈述。");
        if (Has("悄悄", "嘘", "保密", "小声", "别出声", "秘密"))
            directions.Add("说秘密的部分像贴近耳边的低语，接着恢复平常音量。");
        if (surprise && !steps)
            directions.Add("铺垫时收着说，揭晓时才带出恍然大悟的惊喜和笑意。");
        if (!steps && Has("好不好嘛", "拜托啦", "人家", "好嘛", "求你啦", "呀？", "嘛～"))
            directions.Add("请求或反问的尾音稍软，带点撒娇，别拖长。");
        return string.Concat(directions);
    }

    public static bool Matches(string voice, string? resource) => voice switch
    {
        Xiaohe2 => resource == Resource2,
        Xiaohe3 => resource == Resource3,
        _ => resource != Resource3 && !(resource == Resource2 && voice.EndsWith("_moon_bigtts", StringComparison.Ordinal)),
    };

    // 单向 HTTP 3.0。默认高音质，扩展标签单独走低延迟模式。音效只在首段插入一次，跨段保持连续说话方式。
    // https://docs.volcengine.com/docs/doubao-voice/audio-emotion-tag-inline-best-practices?lang=zh
    public sealed record Cue(string Id, string Name, bool Once = false, bool LowLatency = false);
    public static readonly IReadOnlyList<Cue> Cues =
    [
        new("happy", "开心"),
        new("excited", "兴奋"),
        new("surprised", "惊讶"),
        new("whispering", "耳语"),
        new("nervous", "紧张"),
        new("tired", "疲惫"),
        new("frustrated", "懊恼"),
        new("sarcastic", "讽刺"),
        new("sad", "伤心"),
        new("angry", "生气"),
        new("fearful", "害怕"),
        new("panicked", "惊慌"),
        new("disgusted", "厌恶"),
        new("desperate", "急切"),
        new("stammering", "结巴"),
        new("shouting", "大喊"),
        new("muttering", "嘟囔"),
        new("crying", "哭着说"),
        new("trembling", "声音发抖"),
        new("chuckles", "轻笑", true),
        new("giggles", "咯咯笑", true),
        new("laughs", "笑声", true),
        new("sighs", "叹气", true),
        new("gasps", "倒吸气", true),
        new("inhales deeply", "深吸气", true),
        new("exhales sharply", "急呼气", true),
        new("yawns", "打哈欠", true),
        new("sobs", "抽泣", true),
        new("scoffs", "嗤笑", true),
        new("pants", "急喘", true),
        new("wheezing", "喘鸣声", true),
        new("clears throat", "清嗓子", true),
        new("coughs", "咳嗽声", true),
        new("groans", "痛哼", true),
        new("sneezes", "打喷嚏", true),
        new("sniffs", "吸鼻子", true),

        // 仅 fidelity_boost=false 支持的 35 种说话方式与 11 个单次声音动作。
        new("commanding", "命令", LowLatency: true),
        new("indifferent", "冷漠", LowLatency: true),
        new("pleading", "恳求", LowLatency: true),
        new("very low pitch", "音高很低", LowLatency: true),
        new("soft", "轻柔发声", LowLatency: true),
        new("bored", "无聊", LowLatency: true),
        new("reassuring", "安抚", LowLatency: true),
        new("low pitch", "音高低", LowLatency: true),
        new("high pitch", "音高高", LowLatency: true),
        new("distressed", "心理痛苦", LowLatency: true),
        new("laughing", "边笑边说", LowLatency: true),
        new("very high pitch", "音高很高", LowLatency: true),
        new("weak", "无力", LowLatency: true),
        new("very slow", "语速很慢", LowLatency: true),
        new("disappointed", "失望", LowLatency: true),
        new("slow", "慢速", LowLatency: true),
        new("in pain", "疼痛中说话", LowLatency: true),
        new("hopeless", "无望", LowLatency: true),
        new("fast", "快速", LowLatency: true),
        new("panting", "边喘气边说", LowLatency: true),
        new("very fast", "语速很快", LowLatency: true),
        new("very quiet", "极低音量", LowLatency: true),
        new("worried", "担心", LowLatency: true),
        new("quiet", "低音量", LowLatency: true),
        new("sympathetic", "同情", LowLatency: true),
        new("curious", "好奇", LowLatency: true),
        new("embarrassed", "尴尬", LowLatency: true),
        new("loud", "高音量", LowLatency: true),
        new("serious", "严肃", LowLatency: true),
        new("puzzled", "疑惑", LowLatency: true),
        new("guilty", "愧疚", LowLatency: true),
        new("very loud", "极高音量", LowLatency: true),
        new("hurried", "急促", LowLatency: true),
        new("confident", "自信", LowLatency: true),
        new("thoughtful", "若有所思", LowLatency: true),
        new("whimpers", "呜咽", Once: true, LowLatency: true),
        new("cries", "哭声", Once: true, LowLatency: true),
        new("grunts", "闷哼", Once: true, LowLatency: true),
        new("wails", "嚎哭", Once: true, LowLatency: true),
        new("screams", "尖叫", Once: true, LowLatency: true),
        new("inhales", "吸气", Once: true, LowLatency: true),
        new("smacks lips", "咂嘴", Once: true, LowLatency: true),
        new("clicks tongue", "啧舌", Once: true, LowLatency: true),
        new("exhales", "呼气", Once: true, LowLatency: true),
        new("laughing hysterically", "失控狂笑", Once: true, LowLatency: true),
        new("swallows", "吞咽", Once: true, LowLatency: true),
    ];

    public static Cue? FindCue(string id) => Cues.FirstOrDefault(c => c.Id == id);

    public static void ValidateProfile(SpeechProfile profile)
    {
        var voices = profile.Voices;
        if (profile.SupportsInstructions && !voices.All(v => SupportsDirections(v.Id)) ||
            voices.Any(v => SupportsDirections(v.Id)) && voices.Any(v => v.Id != voices[0].Id))
            throw new SpeechException("FEATURE_UNSUPPORTED", "请把新版小何单独配置到相应的语音能力，确认该音色支持表演指令。");
        if (profile.SupportsEmotion && (voices.Any(v => v.Id == Xiaohe2) ||
            voices.Any(v => v.Id == Xiaohe3) && profile.Emotions.Any(id => FindCue(id) == null)))
            throw new SpeechException("EMOTION_UNSUPPORTED", "所选音色不支持该标签，请从当前版本的标签列表选择。");
    }
}
