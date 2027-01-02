/**
 * 前后端共用的标题去噪工具（零 Node 依赖）。
 * 用于统一工程规划时间线与设计记录页（tab=log 关键决策）的表达一致性：
 * 将尾部裸提交哈希、PR 编号、版本前缀抽离为次级标签，正面标题保持简洁人话。
 */

export interface CleanHeadlineResult {
  headline: string;
  versionTag?: string;
  metaTags: string[];
}

function stripInlineNoise(segment: string, metaTags: string[]): string {
  return segment
    .replace(/[（(]\s*(#\d+)\s*[)）]/g, (_, pr: string) => {
      metaTags.push(pr);
      return '';
    })
    .replace(/(?:^|\s)(#\d+)\b/g, (_, pr: string) => {
      metaTags.push(pr);
      return ' ';
    })
    .replace(/(?:^|\s)(?:(?:main|master|主站|主线|提交|commit)\s+)?([0-9a-f]{7,40})\b/gi, (full, hex: string) => {
      if (/[a-f]/i.test(hex) && /\d/.test(hex)) {
        metaTags.push(full.trim());
        return ' ';
      }
      return full;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanPlainHeadline(raw: string): CleanHeadlineResult {
  const text = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!text) return { headline: '', metaTags: [] };

  const metaTags: string[] = [];
  let versionTag: string | undefined;

  const segments = text.split(/\s*[·|]\s*/).map(s => s.trim()).filter(Boolean);
  if (segments.length <= 1) {
    const cleaned = stripInlineNoise(text, metaTags);
    return { headline: cleaned || text, metaTags: [...new Set(metaTags)] };
  }

  const kept: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (i === 0 && /^V\d+$/i.test(seg)) {
      versionTag = seg.toUpperCase();
      continue;
    }
    if (/^#\d+$/.test(seg)) {
      metaTags.push(seg);
      continue;
    }
    if (/^(?:main|master|主站|主线|提交|commit)?\s*[0-9a-f]{7,40}$/i.test(seg) && /[a-f]/i.test(seg) && /\d/.test(seg)) {
      metaTags.push(seg);
      continue;
    }
    if (i === 1 && versionTag && /^(?:交付补充|记录补充|续版补充)$/.test(seg) && segments.length >= 3) {
      metaTags.push(seg);
      continue;
    }
    const cleanedSeg = stripInlineNoise(seg, metaTags);
    if (cleanedSeg) kept.push(cleanedSeg);
  }

  const headline = (kept.length ? kept.join(' · ') : text).replace(/^\d+(?:[–-]\d+)?(?:、\d+)*\s*·\s*/, '').trim();
  return {
    headline: headline || text,
    ...(versionTag ? { versionTag } : {}),
    metaTags: [...new Set(metaTags)],
  };
}
