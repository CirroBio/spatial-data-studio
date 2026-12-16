// Where a link that names a dataset but no item in it lands.
import { stageOfItem, type StageId } from '../app/library';
import type { CatalogItem } from '../data/model';

export type Landing = { kind: 'item'; path: string } | { kind: 'stage'; stage: StageId; query: string } | { kind: 'none' };

/** A dataset's only item, or else the stage holding the first of several, searched for the dataset. */
export function landingFor(items: CatalogItem[], datasetName: string): Landing {
  if (!items.length) return { kind: 'none' };
  if (items.length === 1) return { kind: 'item', path: items[0].path };
  return { kind: 'stage', stage: stageOfItem(items[0]), query: datasetName };
}
