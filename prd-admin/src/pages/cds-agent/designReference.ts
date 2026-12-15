import { getDesignArtifactRun, previewHostedSiteRevision } from '@/services/real/webPages';
import type { QcRun } from '../quick-creation-agent/types';
import { readDraftPage } from './projectCreation';

type DesignReference = { documentHtml: string; text: string; style: string };

// Only the editable summary travels in a project message. The full page stays in the preview.
const styleBudget = 7000;
const color = /#[\da-f]{3,8}\b|\b(?:rgb|hsl)a?\([\d.% ,/+-]+\)|\boklch\([\d.% ,/+-]+\)/gi;
const layout = /^(?:display|grid-template-columns|flex-direction|justify-content|align-items|gap|max-width|border-radius|text-align|font-size|font-weight|line-height|letter-spacing)$/;

function styleHints(root: DocumentFragment) {
  const palette = new Set<string>();
  const tokens = new Map<string, string>();
  const families = new Set<string>();
  const details = new Set<string>();
  function collect(source: string) {
    const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, prop, raw] of css.matchAll(/(?:^|[;{])\s*([\w-]+)\s*:\s*([^;{}]+)/g)) {
      const value = raw.trim().replace(/\s+/g, ' ');
      if (!value || value.length > 220 || /url\s*\(|expression\s*\(|[\\:<>@]/i.test(value)) continue;
      if (prop.startsWith('--')) {
        const swatch = value.match(color)?.[0];
        if (swatch) tokens.set(prop, swatch);
      }
      if (/^(?:color|background|border|fill|stroke|box-shadow)/.test(prop)) {
        for (const match of value.matchAll(color)) if (palette.size < 10) palette.add(match[0]);
      }
      if ((prop === 'font-family' || prop.startsWith('--font')) && families.size < 3
        && /^[\p{L}\p{N} '",_-]{1,100}$/u.test(value)) families.add(value);
      if (layout.test(prop) && details.size < 16 && /^[a-z0-9 (),.%+-]{1,80}$/i.test(value))
        details.add(prop + ': ' + value);
    }
  }
  root.querySelectorAll('style').forEach(node => collect(node.textContent || ''));
  root.querySelectorAll('[style]').forEach(node => collect(node.getAttribute('style') || ''));
  // Imported designs commonly override the framework defaults in the last style block.
  const active = ['--bg', '--fg', '--accent', '--fg-2'].flatMap(key => tokens.get(key) ?? []);
  const swatches = [...new Set([...active, ...palette, ...tokens.values()])].slice(0, 10);
  const hints = [
    swatches.length && '配色 ' + swatches.join('、'),
    families.size && '字体 ' + [...families].join('、'),
    details.size && '排版 ' + [...details].join('，'),
  ].filter(Boolean).join('\n');
  return hints;
}

// Copy only static geometry. No scripts, links, arbitrary CSS, nested HTML, comments or hidden text.
const vectorTags = new Set('g path rect circle ellipse line polyline polygon defs linearGradient radialGradient stop clipPath mask'.split(' '));
const vectorAttrs = new Set(('viewBox width height x y x1 y1 x2 y2 cx cy rx ry r d points transform fill stroke stroke-width ' +
  'stroke-linecap stroke-linejoin stroke-dasharray fill-rule fill-opacity stroke-opacity opacity id offset stop-color ' +
  'stop-opacity gradientUnits gradientTransform clip-path mask').split(' '));

function vectorSample(svg: SVGSVGElement) {
  const copy = svg.cloneNode(true) as SVGSVGElement;
  for (const el of [copy, ...copy.querySelectorAll('*')]) {
    for (const node of [...el.childNodes]) {
      if (!(node.nodeType === Node.ELEMENT_NODE && vectorTags.has((node as Element).localName))) node.remove();
    }
    for (const attr of [...el.attributes]) {
      const value = attr.value;
      if (!vectorAttrs.has(attr.name) || !/^[\w #.,%()+-]+$/.test(value)
        || (/url\s*\(|expression\s*\(/i.test(value) && !/^url\(#[\w-]+\)$/.test(value))) {
        el.removeAttributeNode(attr);
      }
    }
  }
  return copy.querySelector('path,rect,circle,ellipse,line,polyline,polygon') ? copy.outerHTML : '';
}

function summarize(root: DocumentFragment) {
  let summary = styleHints(root);
  const vectors = Array.from(root.querySelectorAll('svg')).filter(s => !s.parentElement?.closest('svg'));
  // Prefer the illustration over small control icons when space is limited.
  const area = (svg: SVGSVGElement) => {
    const box = svg.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
    return box ? box[2] * box[3] || 0 : Number(svg.getAttribute('width')) * Number(svg.getAttribute('height')) || 0;
  };
  const samples = new Set<string>();
  for (const svg of vectors.sort((a, b) => area(b) - area(a))) {
    const sample = vectorSample(svg);
    if (!sample || samples.has(sample)) continue;
    const line = '\n图形 ' + sample;
    if (summary.length + line.length > styleBudget) continue;
    summary += line;
    samples.add(sample);
    if (samples.size === 3) break;
  }
  return summary.trim();
}

export async function getDesignReference(run: QcRun): Promise<DesignReference | null> {
  if (!run.isOwner || run.kind !== 'web' || run.status !== 'done' || !run.previewSiteId || !/^[\w-]+$/.test(run.id)) return null;
  try {
    // The hosted site's current content can be a later edit. Never substitute it for this run.
    const task = await getDesignArtifactRun(run.id);
    if (!task.success || task.data.runId !== run.id || task.data.status.toLowerCase() !== 'done'
      || task.data.artifactType !== 'web-page') return null;
    const { artifactSiteId: siteId, artifactRevisionId: revisionId } = task.data;
    if (!siteId || siteId !== run.previewSiteId || !revisionId
      || !/^[\w-]+$/.test(siteId) || !/^[\w-]+$/.test(revisionId)) return null;
    const response = await previewHostedSiteRevision(siteId, revisionId);
    if (!response.success) return null;
    const { html, revision } = response.data;
    if (revision.id !== revisionId || revision.siteId !== siteId || revision.status !== 'published'
      || revision.sourceRunId !== run.id || !html?.trim()) return null;

    const template = document.createElement('template');
    template.innerHTML = html;
    const root = template.content;
    root.querySelectorAll('svg *').forEach(el => {
      if (/^(foreignObject|animate.*|set|discard|script)$/i.test(el.localName)) el.remove();
    });
    root.querySelectorAll('[src]').forEach(el => {
      if (!el.matches('img') || !/^data:image\//i.test(el.getAttribute('src') || '')) el.removeAttribute('src');
    });
    const { documentHtml, text } = readDraftPage(template.innerHTML);
    // Charts sometimes render their entire copy as SVG text. Keep it editable, outside the geometry.
    const labels = Array.from(root.querySelectorAll('svg text'))
      .filter(el => !el.closest('[hidden],[aria-hidden=true],defs,symbol'))
      .map(el => el.textContent?.trim()).filter(Boolean);
    return { documentHtml, text: [text, ...labels].filter(Boolean).join('\n'), style: summarize(root) };
  } catch {
    return null;
  }
}
