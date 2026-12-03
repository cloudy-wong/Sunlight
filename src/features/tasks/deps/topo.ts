/**
 * P-24 · Kahn 拓扑排序（`O(V+E)`，队列用索引游标，不用 `Array#shift()`）。
 *
 * 输入是 `buildDag()` 的图；输出 `{order}`（前置先出）或 `{error:'DEPS-CYCLE', cycle}`。
 * 失败分支才跑一次迭代式 DFS 定位环（卡面失败模式 ①：10k 图上环检测不能超时；深度附录：
 * 递归 DFS 在 10k 链上会 `RangeError`，所以这里用显式栈）。
 */

import { depsCycle, type DepsCycleResult } from "./errors";
import type { Dag } from "./graph";

export type TopoResult = { order: string[] } | DepsCycleResult;

/** 在 Kahn 的剩余子图里找一个环：沿「任务 → 前置」方向做迭代 DFS，返回首尾同节点的序列。 */
export function findCycle(dag: Dag, remaining: ReadonlySet<string>): string[] {
  const state = new Map<string, 0 | 1 | 2>();
  interface Frame {
    node: string;
    next: number;
    neighbors: readonly string[];
  }
  for (const start of dag.nodes) {
    if (!remaining.has(start) || (state.get(start) ?? 0) !== 0) {
      continue;
    }
    state.set(start, 1);
    const stack: Frame[] = [{ node: start, next: 0, neighbors: dag.prereqs.get(start) ?? [] }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame === undefined) {
        break;
      }
      if (frame.next < frame.neighbors.length) {
        const neighbor = frame.neighbors[frame.next];
        frame.next += 1;
        if (neighbor === undefined || !remaining.has(neighbor)) {
          continue;
        }
        const seen = state.get(neighbor) ?? 0;
        if (seen === 1) {
          const startIndex = stack.findIndex((item) => item.node === neighbor);
          const cycle = stack.slice(startIndex < 0 ? 0 : startIndex).map((item) => item.node);
          cycle.push(neighbor);
          return cycle;
        }
        if (seen === 0) {
          state.set(neighbor, 1);
          stack.push({ node: neighbor, next: 0, neighbors: dag.prereqs.get(neighbor) ?? [] });
        }
        continue;
      }
      state.set(frame.node, 2);
      stack.pop();
    }
  }
  return [...remaining];
}

/**
 * 拓扑排序：前置先出。同层顺序由 `dag.nodes` 行序决定（确定性）。
 * 有环时返回 `{error:'DEPS-CYCLE', cycle}`，`cycle` 首尾同节点（自环 `['A','A']`）。
 */
export function topoOrder(dag: Dag): TopoResult {
  const indegree = new Map<string, number>();
  for (const node of dag.nodes) {
    indegree.set(node, 0);
  }
  for (const edge of dag.edges) {
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const node of dag.nodes) {
    if ((indegree.get(node) ?? 0) === 0) {
      queue.push(node);
    }
  }

  const order: string[] = [];
  let cursor = 0;
  while (cursor < queue.length) {
    const node = queue[cursor];
    cursor += 1;
    if (node === undefined) {
      break;
    }
    order.push(node);
    for (const dependent of dag.dependents.get(node) ?? []) {
      const next = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, next);
      if (next === 0) {
        queue.push(dependent);
      }
    }
  }

  if (order.length < dag.nodes.length) {
    const placed = new Set(order);
    const remaining = new Set(dag.nodes.filter((node) => !placed.has(node)));
    return depsCycle(findCycle(dag, remaining));
  }
  return { order };
}
