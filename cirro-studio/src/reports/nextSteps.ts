// Where a report leads: the analyses that take up what it found, each opened on the column
// the report is about.
import { ACROSS_PARAM, LENS_PARAM, navigate, TASK_PARAM } from '../app/route';
import { updateEncoding } from '../item/displayState';
import type { ClustersSummary } from './ClustersReport';
import type { CompositionSummary } from './CompositionReport';
import type { NeighborhoodsSummary } from './NeighborhoodsReport';
import type { NichesSummary } from './NichesReport';
import type { ResultMeta } from './store';

export interface NextStep {
  label: string;
  about: string;
  // The column it starts on: the tissue is colored by it, which is where a task's own
  // choice of groups starts.
  column: string;
  // The task it opens, or the column Composition counts `column` across.
  open: { task: string } | { across: string };
}

const markers = (column: string): NextStep => ({
  label: 'Find marker genes', about: `the genes that set each ${column} group apart`, column, open: { task: 'markers' },
});
const enrichment = (column: string): NextStep => ({
  label: 'Measure neighborhood enrichment', about: `which ${column} groups sit side by side on the tissue`, column, open: { task: 'neighborhoods' },
});
const niches = (column: string): NextStep => ({
  label: 'Find cellular niches', about: `regions with the same mix of ${column} groups`, column, open: { task: 'niches' },
});

/** The steps on from a result, the likeliest first. */
export function nextSteps({ kind, summary, parameters }: Pick<ResultMeta, 'kind' | 'summary' | 'parameters'>): NextStep[] {
  switch (kind) {
    case 'clusters': {
      const { column } = summary as ClustersSummary;
      return [markers(column), enrichment(column), niches(column)];
    }
    case 'markers': {
      const column = String(parameters.groupby);
      return [enrichment(column), niches(column)];
    }
    case 'neighborhoods':
      return [niches((summary as NeighborhoodsSummary).column)];
    case 'niches': {
      const { column, niche_column: niche } = summary as NichesSummary;
      return [
        { label: 'Compare composition', about: `which ${column} groups each niche holds more or fewer of than the tissue as a whole`, column, open: { across: niche } },
        markers(niche),
      ];
    }
    case 'composition':
      return [markers((summary as CompositionSummary).column)];
    default:
      return [];
  }
}

export function takeStep(wbKey: string, { column, open }: NextStep) {
  updateEncoding(wbKey, 'spatial', { color_by: `obs:${column}` });
  if ('task' in open) navigate({ section: 'task', [TASK_PARAM]: open.task });
  else navigate({ [LENS_PARAM]: 'composition', [ACROSS_PARAM]: open.across });
}
