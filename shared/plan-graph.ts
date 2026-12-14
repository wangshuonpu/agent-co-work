import type { StepInput } from './contracts.js';

export function planDepths(steps: Pick<StepInput, 'key' | 'dependsOn'>[]): Map<string, number> {
  const nodes = new Map(steps.map((step) => [step.key, step]));
  if (nodes.size !== steps.length) throw new Error('步骤标识重复');

  const visiting = new Set<string>();
  const depths = new Map<string, number>();
  function depth(key: string): number {
    const cached = depths.get(key);
    if (cached !== undefined) return cached;
    const step = nodes.get(key);
    if (!step) throw new Error('依赖步骤不存在');
    if (visiting.has(key)) throw new Error('步骤依赖存在循环');
    visiting.add(key);
    const level = Math.max(0, ...step.dependsOn.map((dependency) => depth(dependency) + 1));
    visiting.delete(key);
    depths.set(key, level);
    return level;
  }
  nodes.forEach((_, key) => depth(key));
  return depths;
}
