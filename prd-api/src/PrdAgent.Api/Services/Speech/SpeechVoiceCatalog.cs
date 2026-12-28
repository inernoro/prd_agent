using PrdAgent.Core.Models;
using PrdAgent.Core.Services;

namespace PrdAgent.Api.Services.Speech;

/// <summary>快速创作与 MCP 共同读取当前环境的配置。音色标识只在所属能力中唯一。</summary>
internal static class SpeechVoiceCatalog
{
    private const string LegacyXiaoheId = "zh_female_wanwanxiaohe_moon_bigtts";

    // 火山引擎公开音色表的 1.0 中文 Moon 音色（https://www.volcengine.com/docs/6561/1257544）。
    // 只用于管理员首次启用时的可编辑预设。正常读取始终以本环境保存的目录为准。
    internal static SpeechProfile DoubaoStarter(string poolId) => new()
    {
        Name = "豆包配音", ModelPoolId = poolId, Protocol = "doubao-tts", Enabled = true, IsDefault = true,
        DefaultVoiceId = LegacyXiaoheId, MinSpeed = 0.5, MaxSpeed = 2,
        Voices =
        [
            new() { Id = LegacyXiaoheId, Name = "湾湾小何", Languages = ["zh"] },
            new() { Id = "zh_female_qinqienvsheng_moon_bigtts", Name = "亲切女声", Languages = ["zh"] },
            new() { Id = "zh_female_linjianvhai_moon_bigtts", Name = "邻家女孩", Languages = ["zh"] },
            new() { Id = "zh_male_yuanboxiaoshu_moon_bigtts", Name = "渊博小叔", Languages = ["zh"] },
            new() { Id = "zh_male_yangguangqingnian_moon_bigtts", Name = "阳光青年", Languages = ["zh"] },
            new() { Id = "zh_female_tianmeixiaoyuan_moon_bigtts", Name = "甜美小源", Languages = ["zh"] },
            new() { Id = "zh_female_qingchezizi_moon_bigtts", Name = "清澈梓梓", Languages = ["zh"] },
            new() { Id = "zh_male_jieshuoxiaoming_moon_bigtts", Name = "解说小明", Languages = ["zh"] },
            new() { Id = "zh_female_kailangjiejie_moon_bigtts", Name = "开朗姐姐", Languages = ["zh"] },
            new() { Id = "zh_male_linjiananhai_moon_bigtts", Name = "邻家男孩", Languages = ["zh"] },
            new() { Id = "zh_female_tianmeiyueyue_moon_bigtts", Name = "甜美悦悦", Languages = ["zh"] },
            new() { Id = "zh_female_xinlingjitang_moon_bigtts", Name = "心灵鸡汤", Languages = ["zh"] },
            new() { Id = "zh_female_shuangkuaisisi_moon_bigtts", Name = "爽快思思", Languages = ["zh", "en"] },
            new() { Id = "zh_male_wennuanahu_moon_bigtts", Name = "温暖阿虎", Languages = ["zh", "en"] },
            new() { Id = "zh_male_shaonianzixin_moon_bigtts", Name = "少年梓辛", Languages = ["zh", "en"] },
            new() { Id = "zh_male_yuzhouzixuan_moon_bigtts", Name = "豫州子轩", Languages = ["zh"] },
            new() { Id = "zh_female_daimengchuanmei_moon_bigtts", Name = "呆萌川妹", Languages = ["zh"] },
            new() { Id = "zh_male_guangxiyuanzhou_moon_bigtts", Name = "广西远舟", Languages = ["zh"] },
            new() { Id = "zh_female_wanqudashu_moon_bigtts", Name = "湾区大叔", Languages = ["zh"] },
            new() { Id = "zh_male_guozhoudege_moon_bigtts", Name = "广州德哥", Languages = ["zh"] },
            new() { Id = "zh_male_haoyuxiaoge_moon_bigtts", Name = "浩宇小哥", Languages = ["zh"] },
            new() { Id = "zh_male_beijingxiaoye_moon_bigtts", Name = "北京小爷", Languages = ["zh"] },
            new() { Id = "zh_male_jingqiangkanye_moon_bigtts", Name = "京腔侃爷", Languages = ["zh", "en"] },
            new() { Id = "zh_female_meituojieer_moon_bigtts", Name = "妹坨洁儿", Languages = ["zh"] },
            new() { Id = "zh_female_gaolengyujie_moon_bigtts", Name = "高冷御姐", Languages = ["zh"] },
            new() { Id = "zh_male_aojiaobazong_moon_bigtts", Name = "傲娇霸总", Languages = ["zh"] },
            new() { Id = "zh_female_meilinvyou_moon_bigtts", Name = "魅力女友", Languages = ["zh"] },
            new() { Id = "zh_male_shenyeboke_moon_bigtts", Name = "深夜播客", Languages = ["zh"] },
            new() { Id = "zh_female_sajiaonvyou_moon_bigtts", Name = "柔美女友", Languages = ["zh"] },
            new() { Id = "zh_female_yuanqinvyou_moon_bigtts", Name = "撒娇学妹", Languages = ["zh"] },
            new() { Id = "zh_male_dongfanghaoran_moon_bigtts", Name = "东方浩然", Languages = ["zh"] },
            new() { Id = "zh_female_wenrouxiaoya_moon_bigtts", Name = "温柔小雅", Languages = ["zh"] },
        ],
    };

    internal static SpeechProfile StarterForResource(string poolId, string? resourceId)
    {
        if (resourceId is not (DoubaoSpeech.Resource2 or DoubaoSpeech.Resource3)) return DoubaoStarter(poolId);
        var v3 = resourceId == DoubaoSpeech.Resource3;
        var id = v3 ? DoubaoSpeech.Xiaohe3 : DoubaoSpeech.Xiaohe2;
        var name = v3 ? "小何3.0" : "小何2.0";
        return new SpeechProfile
        {
            Name = name, ModelPoolId = poolId, Protocol = "doubao-tts", Enabled = true, IsDefault = true,
            DefaultVoiceId = id, MinSpeed = .5, MaxSpeed = 2, MaxTextChars = 256, MaxConcurrentRuns = 1,
            DailyCharacterQuota = SpeechQuotaPolicy.Minimum, SupportsInstructions = true, SupportsEmotion = v3,
            Emotions = v3 ? DoubaoSpeech.Cues.Select(c => c.Id).ToList() : [],
            Voices = [new() { Id = id, Name = name, Languages = ["zh"] }],
        };
    }

    internal sealed record Style(string Id, string Name, bool Once = false, bool LowLatency = false);
    internal sealed record Voice(string Id, string Name, IReadOnlyList<string> Languages, string? PreviewUrl,
        bool Recommended, string? Description, string[] Tags, Style[] Styles);

    private static (string? Description, string[] Tags) Describe(string id) => id switch
    {
        DoubaoSpeech.Xiaohe2 => ("咬字清楚，像同事在身边带着操作。", ["自然对话", "教学演示", "清晰提问"]),
        DoubaoSpeech.Xiaohe3 => ("能从耳语转到惊喜，适合有情绪变化的片段。", ["情绪演绎", "轻笑", "耳语"]),
        LegacyXiaoheId => ("带台湾腔的轻快女声，适合日常分享。", ["亲切", "生活口播"]),
        "zh_male_shaonianzixin_moon_bigtts" => ("明亮的少年音，适合活力开场。", ["少年感", "中英双语"]),
        "zh_female_shuangkuaisisi_moon_bigtts" => ("爽利明快，适合短句和快节奏介绍。", ["干练", "产品介绍"]),
        "zh_male_yangguangqingnian_moon_bigtts" => ("开朗清新的青年男声，适合活动介绍。", ["阳光", "活动开场"]),
        "zh_male_yuanboxiaoshu_moon_bigtts" => ("沉稳的成熟男声，适合解释复杂概念。", ["沉稳", "知识讲解"]),
        "zh_male_shenyeboke_moon_bigtts" => ("舒缓的低声叙述，适合陪伴式独白。", ["低沉", "夜话"]),
        "zh_female_linjianvhai_moon_bigtts" => ("自然柔和，适合讲述身边的小故事。", ["清新", "日常叙事"]),
        "zh_female_daimengchuanmei_moon_bigtts" => ("带四川口音，适合俏皮的情景对白。", ["川味", "俏皮"]),
        "zh_male_jingqiangkanye_moon_bigtts" => ("京腔对白，适合闲聊和趣味点评。", ["京味", "幽默"]),
        _ => (null, []),
    };

    private static readonly Dictionary<string, (string Label, string Direction)> Directions = new()
    {
        ["guide"] = ("清晰带练", "像耐心的讲师，在学员身边演示。动作分明，数字和关键步骤读清楚。"),
        ["chat"] = ("自然聊天", "用自然的台湾口音，像跟熟悉的朋友聊天，口语轻松，有自然停顿。"),
        ["question"] = ("悬念提问", "像讲故事一样，关键问题处语调上扬，稍停一下，再慢慢揭晓答案。"),
        ["sweet"] = ("笑着撒娇", "用甜甜的台湾腔，笑着向好朋友撒娇，声音软糯俏皮，尾音轻轻拖长。"),
    };

    private static Style[] StylesFor(SpeechProfile profile, string id)
    {
        if (profile.Protocol != "doubao-tts" || !DoubaoSpeech.SupportsDirections(id)) return [];
        var styles = new List<Style>();
        if (profile.SupportsInstructions)
            styles.AddRange(Directions.Select(d => new Style(d.Key, d.Value.Label)));
        if (id == DoubaoSpeech.Xiaohe3 && profile.SupportsEmotion)
            styles.AddRange(DoubaoSpeech.Cues.Where(c => profile.Emotions.Contains(c.Id)).Select(c => new Style(c.Id, c.Name, c.Once, c.LowLatency)));
        return styles.ToArray();
    }

    internal static SpeechOptions NarrationOptions(SpeechProfile profile, long? revision, string voiceId, double? speed, string? styleId)
    {
        var request = new SpeechOptions
        {
            ProfileRevision = revision, VoiceId = voiceId, Speed = speed,
            Format = profile.Formats.Contains("pcm") ? "pcm" : "mp3",
        };
        if (styleId != null)
        {
            if (!StylesFor(profile, voiceId).Any(s => s.Id == styleId))
                throw new SpeechException("STYLE_UNAVAILABLE", "当前音色不支持这种读法，请重新选择。");
            if (Directions.TryGetValue(styleId, out var direction)) request.Instructions = direction.Direction;
            else request.Emotion = styleId;
        }
        return SpeechCapabilityPolicy.ResolveOptions(profile, request);
    }
    internal sealed record Entry(SpeechProfile Profile, bool QuickCreation, Voice[] Voices)
    {
        public string PreferredVoiceId => Voices.FirstOrDefault(v => v.Recommended)?.Id ?? Profile.DefaultVoiceId;
    }

    public static IEnumerable<Entry> Read(IEnumerable<SpeechProfile> profiles, bool quickCreationOnly, string? voice = null)
    {
        var query = voice?.Trim();
        // 先按环境默认项排序，让直接读取目录首项的旧客户端也能跟随默认设置。
        var enabled = profiles.Where(p => p.Enabled).OrderByDescending(p => p.IsDefault).ToArray();
        var primary = enabled.FirstOrDefault(p => p.IsDefault && SupportsNarration(p));
        // 没有适用的默认能力时，沿用旧目录的湾湾小何推荐规则。
        var recommended = primary ?? enabled.FirstOrDefault(p => SupportsNarration(p)
            && p.Voices.Any(v => v.Id == LegacyXiaoheId));
        var entries = enabled.Select(p => CreateEntry(p,
            p == recommended ? primary?.DefaultVoiceId ?? LegacyXiaoheId : null));
        if (quickCreationOnly)
            entries = entries.Where(e => e.QuickCreation)
                .OrderByDescending(e => e.Profile == recommended);

        // 先确定完整目录的推荐顺序，再缩小查询范围。搜索不能回退到另一个音色。
        if (string.IsNullOrEmpty(query)) return entries;
        return entries.Select(e => e with
        {
            Voices = e.Voices.Where(v => v.Name.Contains(query, StringComparison.OrdinalIgnoreCase)
                || v.Id.Contains(query, StringComparison.OrdinalIgnoreCase)).ToArray(),
        }).Where(e => e.Voices.Length > 0);
    }

    private static bool SupportsNarration(SpeechProfile profile) =>
        (profile.Protocol == "doubao-tts" || profile is { Protocol: "openai", EnableOpenAiNarration: true })
        && profile.Formats.Any(f => f is "pcm" or "mp3");

    private static Entry CreateEntry(SpeechProfile profile, string? recommendedVoiceId)
    {
        var quickCreation = SupportsNarration(profile);
        var voices = profile.Voices.Select(v =>
        {
            var (description, tags) = Describe(v.Id);
            return new Voice(v.Id, v.Name, v.Languages, v.PreviewUrl, v.Id == recommendedVoiceId,
                description, tags, StylesFor(profile, v.Id));
        }).OrderByDescending(v => v.Recommended).ToArray();
        return new Entry(profile, quickCreation, voices);
    }
}
