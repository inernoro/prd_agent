using System.Globalization;
using SixLabors.Fonts;
using SixLabors.ImageSharp;
using SixLabors.ImageSharp.Drawing;
using SixLabors.ImageSharp.Drawing.Processing;
using SixLabors.ImageSharp.Formats.Png;
using SixLabors.ImageSharp.PixelFormats;
using SixLabors.ImageSharp.Processing;

namespace PrdAgent.Api.Services;

/// <summary>Draw trusted primitives only. Never execute a course, pass its strings to ffmpeg, or read external assets.</summary>
internal sealed class DeliveryMotion(FontFamily family)
{
    private static readonly Color Paper = Color.ParseHex("FAF8F0"), Ink = Color.ParseHex("102F36"),
        Green = Color.ParseHex("087461"), Mint = Color.ParseHex("D8F1E7"), Peach = Color.ParseHex("FFE5CD"),
        Rust = Color.ParseHex("AD431E"), Muted = Color.ParseHex("50666B"), Track = Color.ParseHex("D5DDD7"),
        Blue = Color.ParseHex("30568B"), Sky = Color.ParseHex("DEEBF9");
    private static readonly PngEncoder Encoder = new() { CompressionLevel = PngCompressionLevel.BestSpeed, FilterMethod = PngFilterMethod.None };

    // Retain exact audio boundaries. Key frames are sparse when only the subtitle changes.
    public void Draw(string folder, List<string> list, InformationDeliveryChapter ch, int chapter, int count,
        IReadOnlyList<(string Text, double Duration)> spans, CancellationToken ct)
    {
        var scene = ch.Scene!;
        var total = spans.Sum(p => p.Duration);
        var captions = new List<(double At, string Text)>();
        double start = 0;
        foreach (var (line, duration) in spans)
        {
            var parts = Captions(line);
            foreach (var (offset, text) in parts) captions.Add((start + duration * offset / line.Length, text));
            start += duration;
        }
        // Move at video frame rate, then hold each new state. Subtitle pages share the corresponding TTS segment.
        var moments = new SortedSet<double>(captions.Select(c => c.At));
        var motion = Math.Min(total * .8, 5);
        for (var i = 0; i / 12d < motion; i++) moments.Add(i / 12d);
        moments.Add(total);
        var times = moments.ToArray();
        using var slide = new Image<Rgba32>(960, 960, Paper);
        slide.Mutate(g =>
        {
            Text(g, $"第 {chapter + 1} 章   /   共 {count} 章", 49, 59, 26, Green, 435, false);
            Text(g, scene.Kind switch
            {
                "clock" => "时间判断", "split" => "拆分示意", "decision" => "条件判断",
                "handoff" => "角色交接", _ => "操作顺序",
            }, 814, 59, 28, Muted, 190);
            g.Fill(Track, new RectangleF(48, 99, 864, 6));
            g.Fill(Green, new RectangleF(48, 99, 864f * (chapter + 1) / count, 6));
            Text(g, ch.Title, 480, 171, 55, Ink, 856);
            Pill(g, 36, 729, 888, 200, 26, Ink);
        });
        var ci = 0;
        for (var i = 0; i < times.Length - 1; i++)
        {
            ct.ThrowIfCancellationRequested();
            while (ci + 1 < captions.Count && captions[ci + 1].At <= times[i]) ci++;
            var at = (float)Math.Min(1, (times[i] + .08) / motion);
            using var frame = slide.Clone();
            frame.Mutate(g =>
            {
                switch (scene.Kind)
                {
                    case "split": Split(g, scene, at); break;
                    case "clock": Clock(g, scene, at); break;
                    case "handoff": Transfer(g, scene, at); break;
                    case "decision": Branch(g, scene, at); break;
                    case "sequence": Sequence(g, scene, at); break;
                    default: throw new InvalidOperationException("教程分镜类型不可用");
                }
                var text = captions[ci].Text;
                var mid = text.Length <= 20 ? 0 : Boundary(text, (text.Length + 1) / 2);
                if (mid == text.Length) mid = 0;
                if (mid > 0) Text(g, text[..mid], 480, 797, 41, Paper, 820);
                Text(g, text[mid..], 480, mid > 0 ? 860 : 828, 41, Paper, 820);
            });
            var file = $"motion-{chapter}-{i}.png";
            frame.SaveAsPng(System.IO.Path.Combine(folder, file), Encoder);
            list.Add($"file '{file}'");
            list.Add("duration " + (times[i + 1] - times[i]).ToString("F6", CultureInfo.InvariantCulture));
        }
    }

    internal static int Boundary(string s, int n)
    {
        if (n >= s.Length) return s.Length;
        if (char.IsLowSurrogate(s[n])) n = n > 1 ? n - 1 : n + 1;
        static bool Numeric(char c) => char.IsAsciiDigit(c) || c is ':' or '.' or '：' or '．';
        if (n <= 0 || n == s.Length || !Numeric(s[n - 1]) || !Numeric(s[n])) return n;
        var start = n;
        while (start > 0 && Numeric(s[start - 1])) start--;
        // When a time starts the label, move the break past it. Leaving the first
        // digit on its own can turn the next line into a different valid time.
        if (start > 0 && !string.IsNullOrWhiteSpace(s[..start])) return start;
        while (n < s.Length && Numeric(s[n])) n++;
        return n;
    }

    private static IEnumerable<(int Offset, string Text)> Captions(string line)
    {
        for (int i = 0; i < line.Length;)
        {
            var end = Math.Min(line.Length, i + 38);
            if (end < line.Length)
            {
                int j = end;
                while (j > i + 16 && !"。！？；，、!?,;".Contains(line[j - 1])) j--;
                end = j > i + 16 ? j : i + Boundary(line[i..], end - i);
            }
            yield return (i, line[i..end].Trim());
            i = end;
        }
    }

    private static float Ease(float t, float a, float b)
    {
        var p = Math.Clamp((t - a) / (b - a), 0, 1);
        return p * p * (3 - 2 * p);
    }

    private static void Dot(IImageProcessingContext g, float x, float y, float size, Color color) =>
        g.Fill(color, new EllipsePolygon(x, y, size));

    private static void Pill(IImageProcessingContext g, float x, float y, float w, float h, float r, Color color)
    {
        g.Fill(color, new RectangleF(x + r, y, w - 2 * r, h));
        g.Fill(color, new RectangleF(x, y + r, w, h - 2 * r));
        foreach (var left in new[] { x + r, x + w - r })
            foreach (var top in new[] { y + r, y + h - r }) Dot(g, left, top, r, color);
    }

    private void Text(IImageProcessingContext g, string text, float x, float y, float size, Color color, float width, bool center = true)
    {
        if (string.IsNullOrWhiteSpace(text)) return;
        var font = family.CreateFont(size);
        var line = InformationDeliveryMediaRenderer.FrameText(font, text);
        var measured = TextMeasurer.MeasureAdvance(line, new TextOptions(font)).Width;
        if (measured > width) font = family.CreateFont(Math.Max(5, size * width / measured));
        g.DrawText(new RichTextOptions(font) { Origin = new PointF(x, y), VerticalAlignment = VerticalAlignment.Center,
            HorizontalAlignment = center ? HorizontalAlignment.Center : HorizontalAlignment.Left }, line, color);
    }

    private static void Line(IImageProcessingContext g, float x, float y, float endX, float endY, Color color, float width = 6) =>
        g.DrawLine(color, width, new PointF(x, y), new PointF(endX, endY));

    private static void Arrow(IImageProcessingContext g, float x, float y, float endX, float endY, float t)
    {
        var dx = endX - x;
        var dy = endY - y;
        var angle = MathF.Atan2(dy, dx);
        var px = x + dx * t;
        var py = y + dy * t;
        Line(g, x, y, endX, endY, Track, 5);
        if (t < .03f) return;
        Line(g, x, y, px, py, Green);
        foreach (var a in new[] { angle + .6f, angle - .6f }) Line(g, px, py, px - MathF.Cos(a) * 20, py - MathF.Sin(a) * 20, Green);
    }

    private void Legend(IImageProcessingContext g, string[] labels, float at)
    {
        for (int i = 0; i < labels.Length; i++)
        {
            var cell = 896f / labels.Length;
            var x = 32 + (i + .5f) * cell;
            var active = at >= (float)i / labels.Length;
            var text = labels[i];
            var max = cell - 30;
            var mid = text.Length >= (labels.Length == 3 ? 9 : 12) ? Boundary(text, text.Length / 2) : 0;
            if (mid == text.Length) mid = 0;
            Pill(g, x - cell / 2 + 7, 596, cell - 14, 106, 18, active ? Mint : Color.White);
            if (mid > 0) Text(g, text[..mid], x, 627, 35, active ? Green : Muted, max);
            Text(g, text[mid..], x, mid > 0 ? 670 : 649, 35, active ? Green : Muted, max);
        }
    }

    private void Split(IImageProcessingContext g, DeliveryScene scene, float t)
    {
        var n = int.Parse(scene.Value!, CultureInfo.InvariantCulture);
        var p = Ease(t, .2f, .83f);
        Text(g, scene.Value!, 480, 261, 51, Rust, 325);
        // A total does not establish a pack size, a number of packs, or an even split.
        var columns = (int)Math.Ceiling(Math.Sqrt(n * 1.28));
        var rows = (int)Math.Ceiling(n / (double)columns);
        var gap = Math.Min(45, Math.Min(318f / columns, 208f / rows));
        var points = new List<IPath>();
        for (var i = 0; i < n; i++)
        {
            var x = 223 + (i % columns - (columns - 1) * .5f) * gap;
            var y = 434 + (i / columns - (rows - 1) * .5f) * gap;
            points.Add(new EllipsePolygon(x, y, gap * .32f));
        }
        g.Fill(Green, new PathCollection(points));
        Arrow(g, 420, 433, 560, 433, p);
        for (var k = 2; k >= 0; k--)
        {
            float d = (k - 1) * 65 * p;
            Pill(g, 664 + d, 361 - d * .66f, 168, 150, 14, k == 0 ? Mint : k == 1 ? Sky : Peach);
            Line(g, 674 + d, 367 - d * .66f, 822 + d, 367 - d * .66f, k == 0 ? Green : k == 1 ? Blue : Rust, 8);
        }
        Text(g, "…", 880, 524, 53, Muted, 80);
        Legend(g, scene.Labels, t);
    }

    private void Clock(IImageProcessingContext g, DeliveryScene scene, float t)
    {
        var clock = TimeOnly.ParseExact(scene.Value!, "HH:mm", CultureInfo.InvariantCulture);
        var offset = Ease(t, .05f, .72f) - 1;
        var minutes = clock.Hour * 60 + clock.Minute + offset;
        var x = 274f;
        var y = 408f;
        Dot(g, x, y, 167, Green); Dot(g, x, y, 160, Color.White);
        void Hand(float angle, float a, float b, Color color, float width)
        {
            float dx = MathF.Sin(angle), dy = -MathF.Cos(angle);
            Line(g, x + a * dx, y + a * dy, x + b * dx, y + b * dy, color, width);
        }
        for (var i = 0; i < 60; i++) Hand(MathF.Tau * i / 60, i % 5 == 0 ? 130 : 143, 150, i % 5 == 0 ? Ink : Track, i % 5 == 0 ? 4 : 2);
        Hand(minutes * MathF.Tau / 720, 0, 80, Ink, 12);
        Hand(minutes * MathF.Tau / 60, 0, 117, Green, 8);
        Hand(t * MathF.Tau, 0, 129, Rust, 3);
        Dot(g, x, y, 11, Ink);
        Text(g, scene.Value!, 680, 392, 100, t < .7f ? Ink : Rust, 388);
        Pill(g, 520, 468, 316, 14, 6, Track);
        Pill(g, 520, 468, 14 + 302 * Ease(t, 0, .74f), 14, 6, Rust);
        Legend(g, scene.Labels, t);
    }

    private void Transfer(IImageProcessingContext g, DeliveryScene scene, float t)
    {
        var n = scene.Labels.Length;
        for (var i = 0; i < n; i++)
        {
            var cell = 896f / n;
            var x = 32 + (i + .5f) * cell;
            var c = i == 0 ? Green : i == 1 ? Blue : Rust;
            var progress = Math.Clamp(t * (n - 1) - i, 0, 1);
            Dot(g, x, 415, 101, i == 0 ? Mint : i == 1 ? Sky : Peach);
            Dot(g, x, 385, 30, c);
            Pill(g, x - 56, 426, 112, 55, 27, c);
            if (i + 1 == n) continue;
            var u = Ease(progress, 0, .91f);
            Arrow(g, x + 110, 415, x + cell - 110, 415, u);
            var doc = x + 41 + u * (cell - 82);
            var top = 306 - 55 * MathF.Sin(u * MathF.PI);
            if (progress > 0 || i == 0)
            {
                Pill(g, doc - 38, top, 76, 86, 9, c);
                for (var j = 0; j < 3; j++) Line(g, doc - 25, top + 24 + 16 * j, doc + 22 - 7 * j, top + 24 + 16 * j, Paper, 5);
            }
        }
        Legend(g, scene.Labels, t);
    }

    private void Branch(IImageProcessingContext g, DeliveryScene scene, float t)
    {
        var progress = Ease(t, .06f, .74f);
        Arrow(g, 414, 460, 546, 460, progress);
        for (var i = 0; i < 2; i++)
        {
            var x = i == 0 ? 224 : 736;
            var active = i == 0 || progress > .92f;
            var accent = i == 0 ? Rust : active ? Green : Muted;
            Pill(g, x - 176, 271, 352, 369, 32, i == 0 ? Peach : active ? Mint : Color.White);
            Text(g, i == 0 ? "触发条件" : "应对行动", x, 350, 39, accent, 290);
            var phrase = scene.Labels[i];
            var mid = phrase.Length > 7 ? Boundary(phrase, (phrase.Length + 1) / 2) : 0;
            if (mid == phrase.Length) mid = 0;
            if (mid > 0) Text(g, phrase[..mid], x, 455, 43, Ink, 321);
            Text(g, phrase[mid..], x, mid > 0 ? 519 : 485, 43, Ink, 321);
            var width = i == 0 ? Ease(t, 0, .26f) : Ease(t, .72f, 1);
            Pill(g, x - 125, 579, 10 + 240 * width, 10, 5, accent);
        }
    }

    private void Sequence(IImageProcessingContext g, DeliveryScene scene, float t)
    {
        var n = scene.Labels.Length;
        for (var i = 0; i < n; i++)
        {
            var x = 32 + (i + .5f) * 896f / n;
            var u = Ease(t, i / (float)n, (i + .9f) / n);
            Dot(g, x, 410, 93, u > .95f ? Mint : Color.White);
            Dot(g, x, 410, 66, u > .95f ? Green : Track);
            if (u > .95f)
            {
                Line(g, x - 32, 408, x - 6, 434, Paper, 10);
                Line(g, x - 6, 434, x + 34, 389, Paper, 10);
            }
            else Text(g, (i + 1).ToString(CultureInfo.InvariantCulture), x, 410, 52, Ink, 100);
            if (i + 1 != n) Arrow(g, x + 96, 410, x + 896f / n - 99, 410, u);
        }
        Legend(g, scene.Labels, t);
    }
}
