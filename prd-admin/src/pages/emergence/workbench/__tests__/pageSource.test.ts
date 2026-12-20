import { expect, it } from 'vitest';
import { readTemplate, taskSupplement } from '../pageSource';
import { boardTask, pageSources, type Session, type Direction } from '../model';

function sample(html: string, name = '旧活动页.html', size = html.length) {
  return { name, size, text: async () => html } as File;
}

it('模板仅作为带来源的文本送入任务，不执行源码', async () => {
  const html = '<!doctype html><html><body>领取<script>throw Error("should not run")</script></body></html>';
  const template = await readTemplate(sample(html));
  expect(template).toEqual({ name: '旧活动页.html', html });
  const extra = taskSupplement(template, '核对规则');
  expect(extra).toContain(JSON.stringify(template));
  expect(extra).toContain('核对规则');
  expect(taskSupplement(undefined, '')).toBe('');
});

it('拒绝过长、不完整的页面及疑似凭据', async () => {
  for (const file of [sample('不是页面'), sample('<html></html>', 'notes.txt'), sample('<html></html>', 'long.html', 32769),
    sample('<html>password="not-a-real-secret"</html>'), sample('<html>\u0000</html>')]) {
    await expect(readTemplate(file)).rejects.toThrow('template');
  }
});

it('只合并当前节点与根目标的逐段依据，排除同树其他分支', () => {
  const first = { materialId: 'tea', materialTitle: '活动规则', quote: '一杯一码', paragraph: 1, hash: 'a' };
  const second = { ...first, paragraph: 2, quote: '复扫不重复发放' };
  const direction = { title: '查看原券', refs: [first], audience: '', unknown: '', task: '展示原券', notes: [], inherited: [] } as unknown as Direction;
  const tree = { title: '开红包', focus: '改版', origin: { title: '领券', refs: [first, second] },
    directions: [direction, { title: '其他业务', refs: [{ ...first, quote: '其他条款' }] }] } as unknown as Session;
  expect(pageSources(tree, direction)).toEqual([first, second]);
  expect(boardTask(tree, direction)).toContain('复扫不重复发放');
  expect(boardTask(tree, direction)).not.toContain('其他条款');
});
