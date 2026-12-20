// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LiveIdea, LiveRoom } from '@/services/real/emergenceLive';
import { leafHeight, leafPosition, leafWidth, perPage, publicBoughs } from '../LiveTree';
import { LiveStage } from '../LiveStage';

const idea = (id: string, isPublic = true): LiveIdea => ({
  id, isPublic, text:'投稿' + id, role:'teach', mine:false, echoes:0, echoed:false, notes:[], takes:[],
});
const room = (ideas: LiveIdea[]): LiveRoom => ({
  id:'a', sourceTitle:'报名体验', seed:'培训与练习', people:1, owner:true, closed:false, phase:'',
  hasTeaching:true, groups:[], ideas, revision:0,
});
let root:Root, container:HTMLDivElement;
const close = vi.fn();
const query = (id:string) => container.querySelector<HTMLButtonElement>(`[data-testid="live-${id}"]`);
const click = (id:string) => act(() => query(id)!.click());
const paint = (data:LiveRoom) => act(() => root.render(<LiveStage room={data} joinUrl="https://example.org/emergence?join=a"
  onClose={close} onExit={() => undefined} />));
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  close.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('未归类也能展示，同一想法不因重复分组出现两次，隐私内容始终不可见', () => {
  const data = room([idea('A'), idea('B'), idea('C'), idea('D',false)]);
  data.groups = [{title:'方向一',ideaIds:['A','B']},{title:'方向二',ideaIds:['A']},{title:'私有',ideaIds:['D']}];
  expect(publicBoughs(data).map(b => b.ideas.map(i => i.id))).toEqual([['A','B'],['C']]);
  paint(data);
  expect(query('stage')?.dataset.ideas).toBe('3');
  expect(query('stage')?.dataset.groups).toBe('1');
  expect(container.textContent).not.toContain('投稿D');
  expect(container.textContent).not.toContain('私有');
  click('branch');
  expect(query('detail')?.textContent).toContain('投稿A');
  expect(query('detail')?.textContent).toContain('投稿B');
});

it('新芽在智能体返回后带上归类和接手方向，详情不显示他人树编号', () => {
  const data = room([idea('X')]);
  paint(data);
  expect(query('branch')?.dataset.state).toBe('pending');
  data.ideas[0].takes.push({state:'done',mine:false, treeId:'private',phase:'',directions:[{title:'到店',detail:'报名练习'}]});
  paint({...data,groups:[{title:'接待',ideaIds:['X']}]});
  expect(query('branch')?.dataset.group).toBe('接待');
  expect(query('direction')?.textContent).toContain('到店');
  click('branch');
  expect(query('detail')?.textContent).toContain('报名练习');
  expect(container.innerHTML).not.toContain('private');
  click('back');
  expect(query('detail')).toBeNull();
});

it('翻组后相同轮询结果保持阅读位置，百人投稿不压缩树叶或重叠', () => {
  const data = room(Array.from({length:100}, (_, i) => idea(String(i))));
  paint(data);
  expect(query('stage')?.dataset.ideas).toBe('100');
  click('prev');
  const first = query('branch')?.dataset.ideaId;
  paint({...data});
  expect(query('branch')?.dataset.ideaId).toBe(first);
  expect(container.querySelectorAll('[data-testid="live-branch"]').length).toBe(perPage);
  for (let i=0; i<perPage; i++) {
    const [x,y] = leafPosition(i);
    for (let j=0; j<i; j++) {
      const [a,b] = leafPosition(j);
      expect(Math.abs(a-x) > leafWidth + 8 || Math.abs(b-y) > leafHeight + 36).toBe(true);
    }
  }
});

it('女孩的节奏不代替关场，关闭后隐藏报名入口并保留方向', () => {
  const data = room([idea('Y')]);
  paint(data);
  const code = query('qr');
  click('jump');
  expect(query('actor')?.firstElementChild?.getAttribute('data-performance')).toBe('jump');
  click('return');
  expect(query('stage')?.dataset.mode).toBe('return');
  expect(query('qr')).toBe(code);
  expect(close).not.toHaveBeenCalled();
  click('close');
  expect(close).toHaveBeenCalledOnce();
  paint({...data,closed:true});
  expect(query('qr')).toBeNull();
  expect(query('branch')).toBeTruthy();
});

it('全员场 500 条等待归类时只显示花苞，原话须点选，六枝固定且不自动翻页', () => {
  const ideas = Array.from({length:500}, (_,n) => ({ ...idea(String(n + 1)), number:n + 1 }));
  const data = { ...room(ideas), audience:true, preview:true, arrivals:500, publicCount:500 };
  paint(data);
  expect(query('progress')?.textContent).toContain('500 条待归类');
  expect(query('quote')).toBeNull();
  expect(query('branch')).toBeNull();
  expect(container.querySelectorAll('.ga-bud')).toHaveLength(36);
  const groups = ['培训','更多灵感','反馈','协作','库存','活动'].map((title,k) => ({
    title, ideaIds: ideas.filter(i => i.number % 6 === k).map(i => i.id),
  }));
  paint({ ...data, groups });
  expect(container.querySelectorAll('[data-testid="live-branch"]')).toHaveLength(6);
  expect(container.querySelector<HTMLElement>('[data-group="更多灵感"]')?.dataset.slot).toBe('5');
  expect(query('next')).toBeNull();
  click('branch');
  expect(query('quote')?.textContent).toBe('“投稿6”');
  click('next-quote');
  expect(query('quote')?.textContent).toBe('“投稿12”');
  const more = Array.from({length:1000}, (_,n) => ({ ...idea(String(n + 501)), number:n + 501 }));
  const large = { ...data, ideas:[...ideas, ...more], publicCount:1500 };
  paint({ ...large, groups });
  expect(query('quote')?.textContent).toBe('“投稿12”');
  expect(query('progress')?.textContent).toContain('1000 条待归类');
  const code = query('qr');
  click('return');
  expect(query('stage')?.dataset.mode).toBe('return');
  expect(query('qr')).toBe(code);
  expect(close).not.toHaveBeenCalled();
  const fullGroups = groups.map((g,k) => ({ ...g, ideaIds: [...g.ideaIds, ...more.filter(i => i.number % 6 === k).map(i => i.id)] }));
  paint({ ...large, groups:fullGroups });
  click('restart');
  expect(query('quote')?.textContent).toBe('“投稿12”');
  expect(query('progress')?.textContent).toContain('全部已归类');
  expect(container.querySelectorAll('.ga-blade')).toHaveLength(600);
});

it('全员收尾只点亮已成功的接手，个人方向与私存不上屏', () => {
  const first = idea('第一句');
  const other = idea('被接手');
  other.takes.push({state:'done',mine:false, treeId:'secret',phase:'',directions:[{title:'方向属于本人',detail:'练习'}]});
  const data = { ...room([first, other, idea('私存',false)]), audience:true, groups:[
    { title:'培训', ideaIds:[first.id, other.id] }, { title:'不公开', ideaIds:['私存'] },
  ] };
  paint(data);
  expect(container.querySelectorAll('.ga-fruit')).toHaveLength(1);
  click('return');
  expect(query('quote')?.textContent).toBe('“投稿被接手”');
  expect(container.innerHTML).not.toContain('方向属于本人');
  expect(container.innerHTML).not.toContain('secret');
  expect(container.textContent).not.toContain('私存');
  expect(container.textContent).not.toContain('不公开');
});
