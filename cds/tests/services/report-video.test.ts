import type { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { reportHasVideo, reportHasVideoAsync } from '../../src/services/report-video.js';

describe('大报告视频识别', () => {
  // 在内存里合成与历史报告量级相同的内嵌录屏。
  const payload = 'Ab+/'.repeat(1_750_000);
  const clip = 'data:video/webm;base64,' + payload;

  it('在 160 MB 解析线程中识别大段内嵌录屏和直接子元素中的折行数据', async () => {
    const limits: Array<number | undefined> = [];
    const recordLimit = (worker: Worker) => limits.push(worker.resourceLimits?.maxOldGenerationSizeMb);
    process.on('worker', recordLimit);
    try {
      await expect(reportHasVideoAsync(`<video src="${clip}"></video>`, 'html')).resolves.toBe(true);
      const folded = ('Ab+/'.repeat(19) + '\r\n').repeat(90_000);
      const source = `<SOURCE src='DATA:video/mp4;codecs=avc1;BASE64,${folded}AA=='>`;
      await expect(reportHasVideoAsync(`<VIDEO controls>${source}</VIDEO>`, 'html')).resolves.toBe(true);
    } finally {
      process.off('worker', recordLimit);
    }
    expect(limits).toEqual([160, 160]);
  });

  it('大海报和空白源不算视频，无引号属性后面的真实源仍然有效', async () => {
    const poster = 'data:image/png;base64,' + payload;
    await expect(reportHasVideoAsync(`<video poster=${poster} src="&#32;"></video>`, 'html')).resolves.toBe(false);
    await expect(reportHasVideoAsync(`<video poster=${poster} src=real.mp4></video>`, 'html')).resolves.toBe(true);
  });

  it('脚本、注释、模板、重复属性和非直接子元素仍按 HTML 结构判定', () => {
    const url = clip.slice(0, 40_000);
    const sample = `<video src="${url}"></video>`;
    expect(reportHasVideo(`<script>'${sample}'</script><!--${sample}--><template>${sample}</template>`)).toBe(false);
    expect(reportHasVideo(`<video src="" src="${url}"><div><source src="${url}"></div></video>`)).toBe(false);
    expect(reportHasVideo(`<video src="${url}" src=""></video>`)).toBe(true);
  });

  it('容错 HTML 中的 / 可以分隔属性，不能把属性名当成数据 URL', () => {
    const url = clip.slice(0, 40_000);
    for (const prefix of ['', '=', "'", '&quot;', 'x="y="']) {
      for (const attr of ['src=clip.mp4', 'src = clip.mp4', 'src="x"']) {
        expect(reportHasVideo(`<video ${prefix}${url}/${attr}></video>`)).toBe(true);
      }
    }
  });

  it('大段文本末尾仍按原始边界解析实体、结束标签和后续播放器', () => {
    const text = clip.slice(0, 40_000);
    const hidden = '<video src="ignored"></video>';
    const html = `<style>${text}${hidden}</style><textarea>${text}${hidden}</textarea>`;
    expect(reportHasVideo(html + '<video src="&#32;&#x20;"></video>')).toBe(false);
    expect(reportHasVideo(html + '<video src="&#32;&#x41;"></video>')).toBe(true);
  });

  it('Markdown 先区分代码示例和真实播放器', async () => {
    const sample = `<video><source src="${clip}"></video>`;
    const examples = ['```html', sample, '```', '', '`<video src="clip.mp4"></video>`'].join('\n');
    await expect(reportHasVideoAsync(examples, 'md')).resolves.toBe(false);
    await expect(reportHasVideoAsync(sample, 'md')).resolves.toBe(true);
  });
});
