using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services.Speech;

/// <summary>快速创作与 MCP 共同读取当前环境的配置。音色标识只在所属能力中唯一。</summary>
internal static class SpeechVoiceCatalog
{
    private const string RecommendedVoiceId = "zh_female_wanwanxiaohe_moon_bigtts";

    // 火山引擎公开音色表的 1.0 中文 Moon 音色（https://www.volcengine.com/docs/6561/1257544）。
    // 只用于管理员首次启用时的可编辑预设。正常读取始终以本环境保存的目录为准。
    internal static SpeechProfile DoubaoStarter(string poolId) => new()
    {
        Name = "豆包配音", ModelPoolId = poolId, Protocol = "doubao-tts", Enabled = true, IsDefault = true,
        DefaultVoiceId = RecommendedVoiceId, MinSpeed = 0.5, MaxSpeed = 2,
        Voices =
        [
            new() { Id = RecommendedVoiceId, Name = "湾湾小何", Languages = ["zh"] },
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

    internal sealed record Voice(string Id, string Name, IReadOnlyList<string> Languages, string? PreviewUrl, bool Recommended);
    internal sealed record Entry(SpeechProfile Profile, bool QuickCreation, Voice[] Voices)
    {
        public string PreferredVoiceId => Voices.FirstOrDefault(v => v.Recommended)?.Id ?? Profile.DefaultVoiceId;
    }

    public static IEnumerable<Entry> Read(IEnumerable<SpeechProfile> profiles, bool quickCreationOnly, string? voice = null)
    {
        var query = voice?.Trim();
        var entries = profiles.Where(p => p.Enabled).Select(CreateEntry);
        if (quickCreationOnly)
            entries = entries.Where(e => e.QuickCreation)
                .OrderByDescending(e => e.Voices.Any(v => v.Recommended))
                .ThenByDescending(e => e.Profile.IsDefault);

        // 先确定完整目录的推荐顺序，再缩小查询范围。搜索不能回退到另一个音色。
        if (string.IsNullOrEmpty(query)) return entries;
        return entries.Select(e => e with
        {
            Voices = e.Voices.Where(v => v.Name.Contains(query, StringComparison.OrdinalIgnoreCase)
                || v.Id.Contains(query, StringComparison.OrdinalIgnoreCase)).ToArray(),
        }).Where(e => e.Voices.Length > 0);
    }

    private static Entry CreateEntry(SpeechProfile profile)
    {
        var quickCreation = profile.Protocol == "doubao-tts"
            && (profile.Formats.Contains("pcm") || profile.Formats.Contains("mp3"));
        var voices = profile.Voices.Select(v => new Voice(v.Id, v.Name, v.Languages, v.PreviewUrl,
                quickCreation && v.Id == RecommendedVoiceId))
            .OrderByDescending(v => v.Recommended).ToArray();
        return new Entry(profile, quickCreation, voices);
    }
}
