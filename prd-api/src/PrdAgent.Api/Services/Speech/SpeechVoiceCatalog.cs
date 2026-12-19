using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services.Speech;

/// <summary>快速创作与 MCP 共同读取当前环境的配置。音色标识只在所属能力中唯一。</summary>
internal static class SpeechVoiceCatalog
{
    private const string RecommendedVoiceId = "zh_female_wanwanxiaohe_moon_bigtts";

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
