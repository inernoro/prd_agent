import dagre from '@dagrejs/dagre';
import type { Node } from '@xyflow/react';
import type { GraphEdge } from '@/services/real/productAgent';

/** 只为明确追溯的小型关系网分层。大图保留原来的自由定位，避免同步全图排版。 */
export function traceGroup(anchor: string | null, related: ReadonlySet<string> | null, visible: ReadonlySet<string>) {
  if (!anchor || !related || related.size < 3 || related.size > 24) return;
  // 不跨过被筛选掉的节点重建路径。
  if ([...related].every(id => visible.has(id))) return related;
}

/** 以节点实际宽高排布，文字换行也给连线标签留出空间。外部节点保持原位。 */
export function arrangeTrace(nodes: Node[], edges: readonly GraphEdge[], group: ReadonlySet<string>): Node[] {
  const graph = new dagre.graphlib.Graph();
  graph.setGraph({ rankdir: 'TB', nodesep: 18, ranksep: 46 });
  graph.setDefaultEdgeLabel(() => ({}));
  let left = 0;
  for (const node of nodes) {
    if (!group.has(node.id)) {
      left = Math.min(left, node.position.x);
      continue;
    }
    if (!node.measured?.width || !node.measured.height) return nodes;
    graph.setNode(node.id, { width: node.measured.width, height: node.measured.height });
  }
  if (graph.nodeCount() !== group.size) return nodes;
  for (const edge of edges) {
    if (group.has(edge.source) && group.has(edge.target)) graph.setEdge(edge.source, edge.target);
  }
  dagre.layout(graph);
  const offset = left - (graph.graph().width ?? 0) - 250;
  return nodes.map(node => {
    if (!group.has(node.id)) return node;
    const point = graph.node(node.id);
    return { ...node, position: { x: offset + point.x - point.width / 2, y: point.y - point.height / 2 } };
  });
}
