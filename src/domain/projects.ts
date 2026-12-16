import type { Project } from './types.js';

// A project with no date, or one that does not parse, counts as older than any dated one.
export function updatedMs(project: Project): number {
  const ms = project.updatedAt ? Date.parse(project.updatedAt) : Number.NaN;
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

// Newest updated first; a project with no date goes last. The sort is stable, so ties keep SmartUI's order, which
// breaks them by creation time and then name, and every page of one listing agrees with the others.
export function byLastUpdate(projects: readonly Project[]): Project[] {
  return [...projects].sort((a, b) => {
    const left = updatedMs(a);
    const right = updatedMs(b);
    return left === right ? 0 : right > left ? 1 : -1;
  });
}
