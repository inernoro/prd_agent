import type { LiveIdea, LiveRoom } from '@/services/real/emergenceLive';

export type Bough = { id: string; group?: string; ideas: LiveIdea[] };

// 归类只认服务端给出的 id。还未归类的投稿有自己的位置，分类失败也不丢失。
export function publicBoughs(room: Pick<LiveRoom, 'ideas' | 'groups'>): Bough[] {
  const entries = room.ideas.filter(i => i.isPublic);
  const approved = new Set(entries.map(i => i.id));
  const membership = new Map<string, string>();
  for (const group of room.groups) {
    if (!group.title.trim() || !group.ideaIds.every(id => approved.has(id))) continue;
    for (const id of group.ideaIds) if (!membership.has(id)) membership.set(id, group.title);
  }
  const byTitle = new Map<string, Bough>();
  const seen = new Set<string>();
  for (const idea of entries) {
    if (seen.has(idea.id)) continue;
    seen.add(idea.id);
    const group = membership.get(idea.id);
    const id = group ? 'group:' + group : 'bud:' + idea.id;
    const bough = byTitle.get(id) ?? { id, group, ideas: [] as LiveIdea[] };
    bough.ideas.push(idea);
    byTitle.set(id, bough);
  }
  return [...byTitle.values()];
}

// 固定树冠的留白比随人数同比缩小更适合投影。枝条位置与下方实物树干共用同一 1000×700 坐标系。
export const perPage = 6;
const positions = [
  [181, 133], [825, 120], [496, 78], [158, 346], [838, 338], [499, 274],
] as const;
export const leafWidth = 273;
export const leafHeight = 146;
export const leafPosition = (index: number) => positions[index % perPage];

export function grownFrom(idea: LiveIdea) {
  const directions = idea.takes.filter(t => t.state === 'done').flatMap(t => t.directions);
  const busy = idea.takes.some(t => t.state === 'queued' || t.state === 'running');
  return { directions, busy };
}
