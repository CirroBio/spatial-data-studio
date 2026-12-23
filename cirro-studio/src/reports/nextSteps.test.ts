import { describe, expect, it } from 'vitest';
import { TASKS } from '../tasks/TaskList';
import { nextSteps } from './nextSteps';

describe('nextSteps', () => {
  const results = [
    { kind: 'clusters', summary: { column: 'leiden', clusters: ['0', '1'] }, parameters: {} },
    { kind: 'markers', summary: {}, parameters: { groupby: 'leiden' } },
    { kind: 'neighborhoods', summary: { column: 'leiden' }, parameters: {} },
    { kind: 'niches', summary: { column: 'leiden', niche_column: 'niche' }, parameters: {} },
    { kind: 'composition', summary: { column: 'leiden', across: 'niche' }, parameters: {} },
  ] as const;

  it('leads from every report on groups to tasks that exist, on the report\'s own column', () => {
    for (const result of results) {
      const steps = nextSteps(result);
      expect(steps.length).toBeGreaterThan(0);
      for (const { column, open } of steps) {
        expect(['leiden', 'niche']).toContain(column);
        if ('task' in open) expect(TASKS.map((t) => t.id)).toContain(open.task);
      }
    }
  });

  it('counts the groups across the niches made from them', () => {
    expect(nextSteps(results[3])[0]).toMatchObject({ column: 'leiden', open: { across: 'niche' } });
  });

  it('leads nowhere from a test of genes between two groups', () => {
    expect(nextSteps({ kind: 'compare', summary: {}, parameters: {} })).toEqual([]);
  });
});
