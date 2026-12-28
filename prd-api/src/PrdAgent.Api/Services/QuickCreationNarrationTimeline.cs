using System.Buffers.Binary;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;

namespace PrdAgent.Api.Services;

// 使用同一条 PCM 采样时钟定位字幕、切幕和画面。Source 始终指向原稿的时钟。
internal sealed class QuickCreationNarrationTimeline
{
    private const int Rate = SpeechCapabilityPolicy.PcmSampleRate;
    internal sealed record TimeAnchor(double At, double Source);
    internal sealed record SceneTiming(double DurationSec, double SourceDurationSec, List<TimeAnchor> Anchors);
    internal readonly record struct Clip(long Offset, int Samples, int Head, int Tail);
    internal sealed record Line(long Start, long End, double From, double To, List<Clip> Parts);
    internal List<Line> Lines { get; } = [];
    internal long Samples { get; }
    internal double Tempo { get; } = 1;
    internal long Intro => Lines[0].Start;
    private readonly double[] scenes;

    internal QuickCreationNarrationTimeline(double[] scenes, QuickCreationCaption[] captions,
        List<List<Clip>> clips, int? target)
    {
        if (captions.Length == 0 || captions.Length != clips.Count || clips.Any(c => c.Count == 0))
            throw new InvalidOperationException("配音片段与字幕数量不符");
        this.scenes = scenes;
        var total = scenes.Sum();
        var previous = 0d;
        long samples = 0;
        // 跨幕台词按原片全局位置计算一次，不能在下一幕再补一次台词占用的时间。
        for (var i = 0; i < captions.Length; i++)
        {
            var from = Math.Clamp(captions[i].FromSec, previous, total);
            var next = i + 1 < captions.Length ? captions[i + 1].FromSec : total;
            var to = Math.Clamp(Math.Min(captions[i].ToSec, next), from, total);
            var start = samples + (long)Math.Round((from - previous) * Rate);
            var parts = clips[i];
            samples = start + parts.Sum(p => (long)p.Samples);
            Lines.Add(new(start, samples, from, to, parts));
            previous = to;
        }
        Samples = samples + (long)Math.Round((total - previous) * Rate);
        if (target is not > 0) return;
        var targetSamples = target.Value * (long)Rate;
        if (Samples * 100 < targetSamples * 85)
        {
            // 短于目标时也只允许温和拉伸，不靠补静音填满。
            Tempo = Math.Max(0.9, (Samples - Intro) / (targetSamples * 0.92 - Intro));
            return;
        }
        if (Samples * 100 <= targetSamples * 115) return;

        // 仅在整片越界时收短合成器附加的首尾静音。原稿的停顿、句中呼吸和片头不裁掉。
        var desired = (long)Math.Round(targetSamples * 1.07);
        var available = Lines.SelectMany(line => line.Parts).Sum(p => (long)p.Head + p.Tail);
        var fraction = available == 0 ? 0 : Math.Min(1d, (Samples - targetSamples) / (double)available);
        long saved = 0;
        for (var i = 0; i < Lines.Count; i++)
        {
            var line = Lines[i];
            var start = line.Start - saved;
            for (var j = 0; j < line.Parts.Count; j++)
            {
                var part = line.Parts[j];
                var head = (int)(part.Head * fraction);
                var tail = (int)(part.Tail * fraction);
                line.Parts[j] = new(part.Offset + head, part.Samples - head - tail, 0, 0);
                saved += head + tail;
            }
            Lines[i] = line with { Start = start, End = line.End - saved };
        }
        Samples -= saved;
        // 使用保音调滤镜。只在收短空白仍不足时小幅调整，绝不截断尾句。
        if (desired > Intro && Samples > desired)
            Tempo = Math.Min(1.16, (Samples - Intro) / (double)(desired - Intro));
    }

    internal static Clip Measure(ReadOnlySpan<byte> span, long offset)
    {
        if (span.Length == 0 || span.Length % 2 != 0)
            throw new InvalidOperationException("配音解码后的音频无效");
        var first = 0;
        var end = span.Length;
        // 低于约 -52 dBFS 的边界采样才可收短，保留开口前 80ms 和尾音后 140ms。
        static bool Quiet(short value) => value is > -80 and < 80;
        while (first + 1 < end && Quiet(BinaryPrimitives.ReadInt16LittleEndian(span[first..]))) first += 2;
        if (first >= end) return new(offset, span.Length / 2, 0, 0);
        while (end - 2 > first && Quiet(BinaryPrimitives.ReadInt16LittleEndian(span[(end - 2)..]))) end -= 2;
        return new(offset, span.Length / 2, Math.Max(0, first / 2 - Rate * 80 / 1000),
            Math.Max(0, (span.Length - end) / 2 - Rate * 140 / 1000));
    }

    internal static void CheckDuration(double seconds, int? target)
    {
        if (target is > 0 && Math.Abs(seconds - target.Value) > target.Value * 0.15)
            throw new SpeechException("NARRATION_DURATION_OUT_OF_RANGE",
                $"配音后约 {Math.Round(seconds)} 秒，超出所选片长的允许范围。已保留原片，请换个音色或调整语速。", 409);
    }

    internal List<SceneTiming> Align(long outputSamples, IReadOnlyList<string> text, QuickCreationNarrationMix mix)
    {
        if (outputSamples <= Intro || Samples <= Intro) throw new InvalidOperationException("配音没有可用的音频");
        // atempo 输出采样数与理想倍率存在少许偏差。以实测输出首尾为准，长片不会逐句累积漂移。
        double Time(long sample) => (Intro + (sample - Intro) * ((outputSamples - Intro) / (double)(Samples - Intro))) / Rate;
        mix.DurationSec = outputSamples / (double)Rate;
        var points = new List<TimeAnchor> { new(0, 0) };
        for (var i = 0; i < Lines.Count; i++)
        {
            var line = Lines[i];
            var start = Time(line.Start);
            var end = Time(line.End);
            mix.Captions.Add(new(start, end, text[i]));
            points.Add(new(start, line.From));
            points.Add(new(end, line.To));
        }
        points.Add(new(mix.DurationSec, scenes.Sum()));

        var timings = new List<SceneTiming>(scenes.Length);
        var at = 0d;
        var source = 0d;
        var cursor = 0;
        foreach (var duration in scenes)
        {
            var boundary = source + duration;
            var anchors = new List<TimeAnchor> { new(0, 0) };
            while (cursor + 1 < points.Count && points[cursor + 1].Source < boundary)
            {
                var point = points[++cursor];
                if (point.At - at > anchors[^1].At + 0.5 / Rate) anchors.Add(new(point.At - at, point.Source - source));
            }
            // 分镜边界落在一句台词中时，与播放器一样在相邻锚点间线性插值。
            var a = points[cursor];
            var b = points[cursor + 1];
            var stop = timings.Count + 1 == scenes.Length ? mix.DurationSec : b.Source == boundary ? b.At :
                a.At + (b.At - a.At) * ((boundary - a.Source) / (b.Source - a.Source));
            anchors.Add(new(stop - at, duration));
            timings.Add(new(stop - at, duration, anchors));
            source = boundary;
            at = stop;
        }
        return timings;
    }
}
