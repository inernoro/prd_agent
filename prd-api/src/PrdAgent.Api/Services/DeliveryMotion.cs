using System.Globalization;
using System.Text.RegularExpressions;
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

    // The TTS service returns durations per voice file. Anchor to those boundaries,
    // interpolating only within one segment. A voice cut is not a new sentence.
    internal sealed record Beat(double At, int Offset, string Text, bool Focus, DeliveryScene? Scene)
    {
        internal bool Diagram => Scene != null;
    }
    internal static Beat[] Storyboard(InformationDeliveryChapter ch, IReadOnlyList<(string Text, double Duration)> spans)
    {
        var speech = ch.Narration;
        var scene = ch.Scene!;
        var focus = ch.Focus == null ? -1 : speech.IndexOf(ch.Focus, StringComparison.Ordinal);
        var anchor = scene.Value is { } value ? speech.IndexOf(value, StringComparison.Ordinal)
            : DeliveryLesson.LabelStart(speech, scene.Kind, scene.Labels);
        var shots = new List<Beat>();
        double TimeAt(int at)
        {
            double start = 0;
            foreach (var (line, duration) in spans)
            {
                if (at < line.Length) return start + duration * at / line.Length;
                start += duration;
                at -= line.Length;
            }
            return start;
        }
        foreach (var (offset, part) in DeliveryLesson.Sentences(speech))
        {
            var index = shots.Count;
            var end = offset + part.Length;
            var picture = anchor >= offset && anchor < end ? scene : ch.Shots?.GetValueOrDefault(index);
            var highlighted = focus >= 0 && focus < end && offset < focus + ch.Focus!.Length;
            shots.Add(new(TimeAt(offset), offset, part, highlighted, picture));
        }
        return shots.ToArray();
    }

    public void Draw(string folder, List<string> list, InformationDeliveryChapter ch, int chapter, int count,
        IReadOnlyList<(string Text, double Duration)> spans, CancellationToken ct)
    {
        var total = spans.Sum(p => p.Duration);
        var shots = Storyboard(ch, spans);
        var captions = new List<(double At, string Text)>();
        var moments = new SortedSet<double>();
        var lengths = new double[shots.Length];
        for (var i = 0; i < shots.Length; i++)
        {
            var shot = shots[i];
            var duration = (i + 1 == shots.Length ? total : shots[i + 1].At) - shot.At;
            // Keep whole sentences in view, including conditions crossing a TTS split.
            foreach (var (offset, text) in Captions(shot.Text))
            {
                var at = shot.At + duration * offset / shot.Text.Length;
                captions.Add((at, text));
                moments.Add(at);
            }
            var motion = lengths[i] = Math.Min(duration * .82, shot.Diagram ? 4 : 1.3);
            // Limit generated frames even for a long list of very short sentences.
            var steps = Math.Min(Math.Clamp(112 / shots.Length, 1, 48), (int)Math.Ceiling(motion * 12));
            for (var f = 1; f <= steps; f++) moments.Add(shot.At + motion * f / steps);
        }
        moments.Add(total);
        var times = moments.ToArray();
        using var slide = new Image<Rgba32>(960, 960, Paper);
        slide.Mutate(g =>
        {
            Text(g, $"第 {chapter + 1} 章   /   共 {count} 章", 49, 59, 26, Green, 435, false);
            g.Fill(Track, new RectangleF(48, 99, 864, 6));
            g.Fill(Green, new RectangleF(48, 99, 864f * (chapter + 1) / count, 6));
            Text(g, ch.Title, 480, 171, 55, Ink, 856);
            Pill(g, 36, 729, 888, 200, 26, Ink);
        });
        int ci = 0, si = 0;
        for (var i = 0; i < times.Length - 1; i++)
        {
            ct.ThrowIfCancellationRequested();
            while (ci + 1 < captions.Count && captions[ci + 1].At <= times[i]) ci++;
            while (si + 1 < shots.Length && shots[si + 1].At <= times[i]) si++;
            var shot = shots[si];
            var at = (float)Math.Min(1, (times[i] - shot.At + .04) / lengths[si]);
            using var frame = slide.Clone();
            frame.Mutate(g =>
            {
                var scene = shot.Scene;
                var title = scene != null ? scene.Kind switch
                {
                    "clock" => "时间判断", "split" => "拆分示意", "decision" => "条件判断", "options" => "并列选择",
                    "risk" => "识别误读", "correction" => "澄清误解",
                    "handoff" => "角色交接", "extract" => "对照原文", "complete" => "补全信息", _ => "操作顺序",
                } : shot.Focus ? "判断依据" : "讲解";
                Text(g, title, 814, 59, 28, shot.Focus ? Rust : Muted, 190);
                if (scene == null) Explain(g, shots, si, at);
                else switch (scene.Kind)
                {
                    case "split": Split(g, scene, at); break;
                    case "clock": Clock(g, scene, at); break;
                    case "handoff": Transfer(g, scene, at); break;
                    case "decision": case "risk": case "correction": Branch(g, scene, at); break;
                    case "sequence": Sequence(g, scene, at); break;
                    case "options": Options(g, scene, at); break;
                    case "extract": case "complete": Documents(g, scene, at); break;
                    default: throw new InvalidOperationException("教程分镜类型不可用");
                }
                var text = captions[ci].Text;
                var mid = text.Length <= 20 ? 0 : Wrap(text, (text.Length + 1) / 2);
                if (mid == text.Length) mid = 0;
                var ink = shot.Focus ? Peach : Paper;
                if (mid > 0) Text(g, text[..mid], 480, 797, 41, ink, 820);
                Text(g, text[mid..], 480, mid > 0 ? 860 : 828, 41, ink, 820);
            });
            var file = $"motion-{chapter}-{i}.png";
            frame.SaveAsPng(System.IO.Path.Combine(folder, file), Encoder);
            list.Add($"file '{file}'");
            list.Add("duration " + (times[i + 1] - times[i]).ToString("F6", CultureInfo.InvariantCulture));
        }
    }

    private static int Wrap(string text, int preferred)
    {
        for (int i = 0; i <= 9; i++)
            foreach (var k in new[] { preferred - i, preferred + i })
                if (k >= 5 && k <= 24 && text.Length - k is >= 5 and <= 24 && "，、, ；;。".Contains(text[k - 1])) return k;
        return Boundary(text, preferred);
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

    // Retain the actual wording of the rule. A comma does not prove causation.
    // The preceding sentence stays on the page when an exception is introduced.
    private void Explain(IImageProcessingContext g, Beat[] shots, int index, float t)
    {
        var shot = shots[index];
        var previous = index > 0 ? shots[index - 1].Text.Trim() : "";
        var lines = new List<string>();
        var remaining = shot.Text.Trim();
        while (remaining.Length > 0)
        {
            var length = remaining.Length <= 17 || lines.Count >= 4 ? remaining.Length
                : Wrap(remaining, (int)Math.Ceiling(remaining.Length / Math.Min(5d - lines.Count, Math.Ceiling(remaining.Length / 17d))));
            lines.Add(remaining[..length]);
            remaining = remaining[length..].TrimStart();
        }
        var color = shot.Focus ? Rust : Green;
        var paper = shot.Focus ? Peach : Mint;
        var y = previous.Length > 0 ? 518 : 467;
        if (previous.Length > 0)
        {
            var mid = previous.Length > 26 ? Wrap(previous, previous.Length / 2) : 0;
            if (mid == previous.Length) mid = 0;
            if (mid > 0) Text(g, previous[..mid], 480, 266, 29, Muted, 788);
            Text(g, previous[mid..], 480, mid > 0 ? 306 : 285, 29, Muted, 788);
            Line(g, 74, 343, 886, 343, Track, 3);
        }
        var progress = Ease(t, .02f, .85f);
        // The magnifier follows the underlined statement. No answer is inferred.
        float x = 142, cy = y - 19 + 26 * (1 - progress);
        Dot(g, x, y, 95, paper);
        Pill(g, x - 42, y - 60, 88, 120, 8, Color.White);
        for (int i = 0; i < 5; i++) Line(g, x - 26, y - 39 + i * 19, x + (i == 4 ? 7 : 29), y - 39 + i * 19, Track, 5);
        var cx = x - 19 + 34 * progress;
        Line(g, cx + 18, cy + 18, cx + 47, cy + 47, color, 11);
        Dot(g, cx, cy, 33, color); Dot(g, cx, cy, 27, Color.White);
        Line(g, cx - 16, cy, cx + 16, cy, color, 7);
        var spacing = Math.Min(72, 308f / Math.Max(1, lines.Count));
        var top = y - (lines.Count - 1) * spacing / 2;
        for (var j = 0; j < lines.Count; j++)
        {
            var py = top + spacing * j;
            var p = Ease(t, j * .65f / lines.Count, .32f + j * .65f / lines.Count);
            Text(g, lines[j], 272, py, 42, p > .2f || j == 0 ? Ink : Muted, 635, false);
            if (p > 0) Pill(g, 272, py + 27, 6 + Math.Min(609, 41 * lines[j].Length) * p, 6, 3, j + 1 == lines.Count ? color : paper);
        }
    }

    // Different ways of receiving one message. Never imply an order between them.
    private void Options(IImageProcessingContext g, DeliveryScene scene, float t)
    {
        var n = scene.Labels.Length;
        var p = Ease(t, .05f, .67f);
        var cell = 896f / n;
        for (var i = 0; i < n; i++)
        {
            var x = 32 + (i + .5f) * cell;
            Line(g, 480, 312, x, 500, Track, 4);
            Line(g, 480, 312, 480 + (x - 480) * p, 312 + 188 * p, Green, 5);
        }
        Dot(g, 480, 292, 71, Mint);
        Page(g, 480, 292, .6f, Green);
        for (var i = 0; i < n; i++)
        {
            var x = 32 + (i + .5f) * cell;
            var u = Ease(t, .35f + .08f * i, .75f + .08f * i);
            Dot(g, x, 501, 82, u > .5f ? Mint : Color.White);
            ChoiceSymbol(g, scene.Labels[i], x, 501, u);
        }
        Legend(g, scene.Labels, t < .5f ? 0 : 1);
    }

    private static void Page(IImageProcessingContext g, float x, float y, float k, Color color)
    {
        Pill(g, x - 63 * k, y - 76 * k, 126 * k, 152 * k, 12 * k, color);
        Pill(g, x - 56 * k, y - 69 * k, 112 * k, 138 * k, 7 * k, Color.White);
        for (int i = 0; i < 4; i++)
            Line(g, x - 36 * k, y + (-40 + i * 26) * k, x + (i == 3 ? 10 : 37) * k, y + (-40 + i * 26) * k, color, 7 * k);
    }

    private static void ChoiceSymbol(IImageProcessingContext g, string label, float x, float y, float t)
    {
        var shape = Regex.IsMatch(label, @"留空|(?:不|不必|无需|免)(?:输入|填写|填入|写入|填|写)") ? "blank"
            : Regex.IsMatch(label, @"输入|填写|填入|写入") ? "type"
            : label.Contains("视频") || label.Contains("影片") || label.Contains("动画") ? "video"
            : label.Contains("音频") || label.Contains("语音") || label.Contains("听") ? "audio"
            : label.Contains("读") || label.Contains("文") || label.Contains("网页") ? "text" : "choice";
        var c = t > .6 ? Green : Muted;
        switch (shape)
        {
            case "blank":
            case "type":
                // Show the two actual field states side by side. A blank is a
                // fully available option, not a disabled control or a warning.
                Pill(g, x - 61, y - 33, 122, 66, 10, c);
                Pill(g, x - 56, y - 28, 112, 56, 6, Color.White);
                var typed = shape == "blank" ? 0 : (int)(t * 3.9f);
                for (var i = 0; i < typed; i++)
                {
                    var a = x - 41 + 23 * i;
                    Line(g, a, y - 7, a + 16, y - 7, Ink, 6);
                    Line(g, a, y + 6, a + 16, y + 6, Ink, 6);
                }
                var caret = x - 42 + 23 * typed;
                Line(g, caret, y - 17, caret, y + 17, t is > .36f and < .58f ? Track : Blue, 5);
                break;
            case "video":
                Pill(g, x - 53, y - 39, 106, 78, 12, c);
                g.FillPolygon(Paper, new PointF(x - 14, y - 22), new PointF(x + 23, y), new PointF(x - 14, y + 22));
                Line(g, x - 45, y + 49, x - 45 + t * 90, y + 49, c, 5);
                break;
            case "audio":
                for (int k = -4; k <= 4; k++)
                {
                    float h = 12 + MathF.Abs(MathF.Sin((k + t * 3) * 1.2f)) * 32;
                    Pill(g, x + k * 12 - 4, y - h, 8, h * 2, 4, c);
                }
                break;
            case "text":
                Page(g, x, y, .68f, c);
                Line(g, x - 24, y - 10, x - 24 + t * 48, y - 10, Rust, 6);
                break;
            default:
                Dot(g, x, y, 30, c); Dot(g, x, y, 23, Paper);
                break;
        }
    }

    // The reference sheet is never removed. A highlight is copied into the brief,
    // or the missing line moves into the empty place in the working copy.
    private void Documents(IImageProcessingContext g, DeliveryScene scene, float t)
    {
        var extracting = scene.Kind == "extract";
        var p = Ease(t, .15f, .82f);
        var a = 256f;
        var b = 704f;
        const float y = 409;
        var quote = scene.Excerpt;
        Page(g, a, y, 2, Green);
        Arrow(g, extracting ? 415 : 545, y, extracting ? 545 : 415, y, p);
        Pill(g, b - 131, y - 103, 262, 206, 20, extracting ? Mint : Peach);
        var from = extracting ? a : b;
        var to = extracting ? b : a;
        var accent = extracting ? Blue : Rust;
        // The original retains its text when copied. For a missing clause
        // the learner sees the actual words travel into the gap.
        void Strip(float x, float cy)
        {
            if (quote != null)
            {
                var width = Math.Min(360, Math.Max(218, 35 * quote.Length + 24));
                Pill(g, x - width / 2f, cy - 27, width, 54, 10, accent);
                Text(g, quote, x, cy, 37, Color.White, width - 18);
            }
            else
            {
                Pill(g, x - 91, cy - 14, 182, 28, 10, accent);
                Line(g, x - 69, cy, x + 55, cy, Paper, 5);
            }
        }
        if (!extracting)
        {
            g.Fill(Color.White, new RectangleF(a - 94, y - 56, 188, 54));
            for (int k = 0; k < 8; k++)
                Line(g, a - 85 + 22 * k, y - 27, a - 75 + 22 * k, y - 27, Track, 5);
            Text(g, "补充", b, y + 43, 38, Rust, 208);
        }
        else
        {
            Strip(from, y - 28);
            Line(g, b - 76, y + 27, b + 76, y + 27, Green, 10);
            Line(g, b - 76, y + 62, b + 19, y + 62, Green, 10);
        }
        Strip(from + (to - from) * p, y - 28 - 93 * MathF.Sin(p * MathF.PI));
        Legend(g, scene.Labels, t);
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
            var top = 264 - 32 * MathF.Sin(u * MathF.PI);
            if (progress > 0 || i == 0)
            {
                Pill(g, doc - 38, top, 76, 86, 9, c);
                for (var j = 0; j < 3; j++) Line(g, doc - 25, top + 24 + 16 * j, doc + 22 - 7 * j, top + 24 + 16 * j, Paper, 5);
            }
        }
        Legend(g, scene.Labels, t);
    }

    // Draw a complete clause on each line. An effect, even one paired
    // perfectly with its condition, is not necessarily advice to follow.
    private void Branch(IImageProcessingContext g, DeliveryScene scene, float t)
    {
        var warning = scene.Kind == "risk";
        var correction = scene.Kind == "correction";
        var turn = Ease(t, .25f, .66f);
        for (var i = 0; i < 2; i++)
        {
            var first = i == 0;
            var caution = first ? correction : warning;
            var caption = first ? correction ? "误解" : "条件" : correction ? "澄清" : warning ? "可能的误解" : "";
            var y = first ? 319 : 581;
            var color = caution ? Rust : first ? Blue : Green;
            var accent = first || turn > .7f ? color : Muted;
            var progress = first ? Ease(t, 0, .32f) : Ease(t, .59f, .95f);
            var x = first ? 0 : (1 - turn) * 21;
            var phrase = scene.Labels[i];
            if (first || caption.Length > 0)
                Text(g, caption, 530 + x, y - 51, 33, accent, 640);
            var cy = y + (caption.Length == 0 ? 0 : 12);
            Text(g, phrase, 530 + x, cy, 49, Ink, 730);
            var w = Math.Min(716, 49 * phrase.Length);
            Pill(g, 530 - w / 2f + x, cy + 43, w, 10, 5, Track);
            Pill(g, 530 - w / 2f + x, cy + 43, 10 + (w - 10) * progress, 10, 5, accent);

            // A warning is visible even in the first frame. Avoid a check on
            // a consequence or a line through a sentence that already negates it.
            Dot(g, 98, y, 58, first || turn > .7f ? caution ? Peach : first ? Sky : Mint : Color.White);
            if (caution)
            {
                Line(g, 98, y - 32, 98, y + 9, accent, 10);
                Dot(g, 98, y + 27, 6, accent);
            }
            else if (first) Page(g, 98, y, .47f, accent);
            else if (correction)
            {
                var down = Math.Min(1, progress * 3);
                Line(g, 70, y, 70 + 20 * down, y + 20 * down, accent, 9);
                if (progress > .33f)
                {
                    var up = (progress - .33f) / .67f;
                    Line(g, 90, y + 20, 90 + 38 * up, y + 20 - 44 * up, accent, 9);
                }
            }
            else
            {
                // A verbatim statement, not an inferred judgement.
                for (int j = 0; j < 3; j++)
                    Line(g, 72, y - 19 + 19 * j, 77 + (j == 2 ? 27 : 47) * progress, y - 19 + 19 * j, accent, 6);
            }
        }
        var end = 391 + turn * 116;
        var path = warning ? Rust : Green;
        Line(g, 98, 391, 98, 507, Track, 5);
        if (turn > .01f)
        {
            Line(g, 98, 391, 98, end, path, 6);
            Line(g, 82, end - 16, 98, end, path, 6);
            Line(g, 98, end, 114, end - 16, path, 6);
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
