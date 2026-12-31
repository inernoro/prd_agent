import type { GraphEdge, GraphNode } from '@/services/real/productAgent';

/** 搜索会跨版本定位，清空关键词后再按之前选中的版本展示。 */
export function activeGraphVersion(selected: string, keyword: string) {
  return keyword.trim() ? '' : selected;
}

/** 只下移重叠的第二个节点，给两端连线和居中的文字留 64px。 */
export function traceTargetY(top: number, height: number, targetY: number) {
  return Math.max(targetY, top + height + 64);
}

/** 总览有 productId，单产品接口只在请求路径上给出归属。仅连接有明确归属的孤立项。
 * 不用名称或列表顺序推断，不把归属当作版本收录，也不把不可见的端点计入关联数。 */
export function mobileGraphRelations(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  scope?: string,
  versionFilter?: string,
): GraphEdge[] {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const visible = edges.filter(edge => byId.has(edge.source) && byId.has(edge.target));
  // 版本范围按两跳关系计算。此时只用实际边，不能经产品反向扩展到未收录的需求。
  if (versionFilter) return visible;
  const linked = new Set(visible.flatMap(edge => [edge.source, edge.target]));
  for (const node of nodes) {
    if (linked.has(node.id) || (node.type !== 'requirement' && node.type !== 'feature')) continue;
    const owner = node.productId ?? scope;
    if (!owner || (scope && owner !== scope)) continue;
    const source = `product:${owner}`;
    if (byId.get(source)?.type !== 'product') continue;
    visible.push({ id: `${source}->${node.id}:ownership`, source, target: node.id, type: 'ownership' });
  }
  return visible;
}
