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

// Accept explicit book + section references only. Keep ambiguous citations
// readable as submitted rather than picking the first matching document.
export function resolveCitations(sources: InformationDeliverySource[], basis: string[]): SourcePassage[] {
  if (!basis.length) return [];
  const documents = sources.map(indexSource);
  const hits = new Map<string, SourcePassage>();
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
      hits.set(source + ':' + hit.start, hit);
    }
  }
  return [...hits.values()];
}
