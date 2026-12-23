// Where a report leads: the analyses that take up what it found, each opened on the column
// the report is about.
import type { AcrossSummary } from './AcrossReport';
import type { ClustersSummary } from './ClustersReport';
import type { CompositionSummary } from './CompositionReport';
import type { NeighborhoodsSummary } from './NeighborhoodsReport';
import type { NichesSummary } from './NichesReport';
import type { QualitySummary } from './QualityReport';
import type { ResultMeta } from './store';

export interface NextStep {
  label: string;
  about: string;
  // The groups it works on.
  column: string;
  // The task it opens, or the column Composition counts `column` across (null to choose there).
  open: { task: string } | { across: string | null };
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

const across = (column: string): NextStep => ({
  label: 'Compare distances', about: `how far each ${column} group keeps together, and who is near it at each distance`, column, open: { task: 'across' },
});

/** The steps on from a result, the likeliest first. */
export function nextSteps({ kind, summary, parameters }: Pick<ResultMeta, 'kind' | 'summary' | 'parameters'>): NextStep[] {
  switch (kind) {
    case 'clusters': {
      const { column, clusters } = summary as ClustersSummary;
      if (clusters.length < 2) return [];
      return [markers(column), enrichment(column), niches(column)];
    }
    case 'domains': {
      const { column, clusters } = summary as ClustersSummary;
      return clusters.length < 2 ? [] : [markers(column)];
    }
    case 'markers': {
      const column = String(parameters.groupby);
      return [enrichment(column), niches(column)];
    }
    case 'neighborhoods':
      return [across((summary as NeighborhoodsSummary).column), niches((summary as NeighborhoodsSummary).column)];
    case 'across':
      return [niches((summary as AcrossSummary).column)];
    case 'niches': {
      const { column, niche_column: niche } = summary as NichesSummary;
      return [
        { label: 'Compare composition', about: `which ${column} groups each niche holds more or fewer of than the tissue as a whole`, column, open: { across: niche } },
        markers(niche),
      ];
    }
    case 'composition':
      return [markers((summary as CompositionSummary).column)];
    case 'quality': {
      const { column } = summary as QualitySummary;
      return [{ label: 'Compare composition', about: 'choose cell types or regions under Across, to see whether the flagged cells gather in some of them; a cell type flagged often may just be small', column, open: { across: null } }];
    }
    default:
      return [];
  }
}
