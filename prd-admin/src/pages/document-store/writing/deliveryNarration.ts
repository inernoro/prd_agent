/** 每段同时用作一条字幕。按 Unicode 字符切分，优先保留句界与数字，共同组成完整讲稿。 */
export function deliveryNarrationParts(text: string, capacity: number): string[] {
  const size = Math.min(88, Math.floor(capacity));
  if (!Number.isFinite(size) || size < 1) throw new Error('当前语音配置没有可用字数');
  const chars = Array.from(text);
  const parts: string[] = [];
  for (let start = 0; start < chars.length;) {
    let end = Math.min(start + size, chars.length);
    if (end < chars.length) {
      const halfway = start + Math.ceil(size / 2);
      let cut = end;
      while (cut >= halfway && !/[。！？；，、\n!?]/.test(chars[cut - 1])) cut--;
      if (cut >= halfway) end = cut;
      else {
        while (end > halfway && /[0-9:.]/.test(chars[end - 1]) && /[0-9:.]/.test(chars[end])) end--;
      }
      while (end > start + 1 && !chars.slice(end).join('').trim()) end--;
    }
    const part = chars.slice(start, end).join('');
    if (!part.trim()) throw new Error('讲稿有过长的连续空白，请检查课程内容');
    parts.push(part);
    start = end;
  }
  return parts;
}
