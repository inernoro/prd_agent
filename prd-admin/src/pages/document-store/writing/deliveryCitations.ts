import type { InformationDeliverySource } from '@/services/real/webPages';

export type SourcePassage = { source: number; heading: string; start: number; end: number };

// Use only the same archived snapshot that the reader can open. Neither the
// chapter title nor a generated summary is evidence of what the source said.
function indexSource(doc: InformationDeliverySource, source: number) {
  const names = new Set([doc.title, doc.title.replace(/\.[a-zA-Z0-9]{1,8}$/, '')]);
  const sections = new Map<string, SourcePassage[]>();
  const headings: RegExpMatchArray[] = [];
  let fence = '';
  for (const match of doc.content.matchAll(/^(?:(#{1,6})[ \t]+([^\r\n]+)| {0,3}(`{3,}|~{3,})([^\r\n]*))$/gm)) {
    if (match[3]) {
      if (!fence) fence = match[3];
      else if (match[3].startsWith(fence) && !match[4].trim()) fence = '';
    } else if (!fence) headings.push(match);
  }
  for (const [i, match] of headings.entries()) {
    const heading = match[2].trim();
    if (match[1] === '#') {
      if (i === 0) names.add(heading);
      continue;
    }
    const start = match.index! + match[0].length;
    const end = headings[i + 1]?.index ?? doc.content.length;
    const entries = sections.get(heading) ?? [];
    entries.push({ source, heading, start, end });
    sections.set(heading, entries);
  }
  return { names, sections, doc, source };
}

// Use the quoted text only as an anchor, never as evidence on its own.
// Keep the complete item, including wrapped lines with prerequisites and
// exceptions. If the quote is missing, repeated or in code, keep the section.
function locateItem(content: string, section: SourcePassage, quote: string): SourcePassage | undefined {
  const text = content.slice(section.start, section.end);
  const index = text.indexOf(quote);
  if (index < 0 || text.lastIndexOf(quote) !== index || /^ {0,3}(?:~~~|\x60\x60\x60)/m.test(text)) return;
  // A blank line is a paragraph boundary in prose. For a list we keep
  // indented continuations and nested bullets with their parent. A CRLF
  // must never become a second, empty line.
  const lines = [...text.matchAll(/[^\r\n]+/g)].filter(m => m[0].trim()).map(m => ({
    at: m.index!,
    end: m.index! + m[0].length,
    indent: m[0].search(/\S/),
    list: /^(?:\d{1,4}(?:[、）)]|[.．](?!\d))|[-*+] +)/.test(m[0].trimStart()),
  }));
  const base = lines.reduce((indent, line) => line.list ? Math.min(indent, line.indent) : indent, Infinity);
  let start = 0;
  let end = text.length;
  for (const [i, line] of lines.entries()) {
    const prev = lines[i - 1];
    const paragraph = prev && /(?:\r\n|\r(?!\n)|\n)[ \t]*(?:\r\n|\r|\n)/.test(text.slice(prev.end, line.at));
    if (prev && (line.indent > base || (!paragraph && !line.list))) continue;
    if (line.at <= index) start = line.at;
    else {
      end = prev?.end ?? line.at;
      break;
    }
  }
  if (index + quote.length > end || !text.slice(start, end).trim()) return;
  return { ...section, start: section.start + start, end: section.start + end };
}

// Accept explicit book + section references only. Keep ambiguous citations
// readable as submitted rather than picking the first matching document.
export function resolveCitations(sources: InformationDeliverySource[], basis: string[]): SourcePassage[] {
  if (!basis.length) return [];
  const documents = sources.map(indexSource);
  const hits = new Map<string, { section: SourcePassage; items: Map<number, SourcePassage> }>();
  for (const line of basis) {
    for (const ref of line.matchAll(/《([^《》\n]+)》([^《\n]*)/g)) {
      const candidates = documents.filter(d => d.names.has(ref[1].trim()));
      if (candidates.length !== 1) continue;
      const { sections, doc, source } = candidates[0];
      const tail = ref[2].trim().replace(/^[·#：:、]\s*/, '');
      const section = tail.match(/^(?:「([^」]+)」|“([^”]+)”)/);
      const heading = (section?.[1] ?? section?.[2] ?? tail.split(/[，。；：:、]/, 1)[0]).trim();
      const matches = sections.get(heading);
      if (matches?.length !== 1) continue;
      const hit = matches[0];
      if (!doc.content.slice(hit.start, hit.end).trim()) continue;
      const key = source + ':' + hit.start;
      const found = hits.get(key) ?? { section: hit, items: new Map<number, SourcePassage>() };
      hits.set(key, found);
      const after = tail.slice(section?.[0].length ?? heading.length).trim();
      const quote = after.match(/^[，,：:、；]\s*原句\s*[：:]?\s*(?:「([^」]+)」|“([^”]+)”)/);
      const anchor = (quote?.[1] ?? quote?.[2])?.trim();
      if (anchor && anchor.length >= 4) {
        const item = locateItem(doc.content, hit, anchor);
        if (item) found.items.set(item.start, item);
      }
    }
  }
  // A wide and a precise citation can refer to the same section. Avoid
  // overlapping marks (which would otherwise duplicate the snapshot text).
  const matches = [...hits.values()];
  return [
    ...matches.flatMap(hit => [...hit.items.values()]),
    ...matches.filter(hit => !hit.items.size).map(hit => hit.section),
  ];
}
