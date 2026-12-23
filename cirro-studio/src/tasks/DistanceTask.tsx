// Distance to a region or cell type: how far each cell is from the nearest of a group of
// cells (a cell type, or cells drawn around on the tissue), and how the groups and the
// genes of the other cells change going away from it. The distance goes into the draft as
// a column of values; the run is kept with the data and opens as its report.
import { useState } from 'react';
import { DISTANCE_BANDS } from '../analysis/defaults';
import { distanceBands } from '../analysis/distance';
import { describeError } from '../cirro/session';
import { coordinateUnit, storeReader } from '../figures/scaleBar';
import { useArmedSelection, useSelection } from '../item/selection';
import { bandNames, type DistanceSummary } from '../reports/DistanceReport';
import { openReport } from '../reports/parts';
import { keepResult, type KeptTable } from '../reports/store';
import { storeOf } from '../workbench/workbench';
import { freeName, readCoords, readExpression, readGroups, readSamples } from './data';
import { ColumnSelect, GroupPicker, groupLabel, JobStatus, membership, SampleSelect, writeObsColumn, type GroupSpec } from './parts';
import type { TaskProps } from './TaskPanel';
import { useJob } from './useJob';
import { useSamples, useSpatialTask } from './useSpatialTask';

export default function DistanceTask({ wb, unit }: TaskProps) {
  const { handle, session, coords } = useSpatialTask(wb);
  const selection = useSelection(wb.key);
  const samples = useSamples(wb, coords);
  const [from, setFrom] = useState<GroupSpec | null>(null);
  const [follow, setFollow] = useState<GroupSpec | null>({ kind: 'rest' });
  const [column, setColumn] = useState('');
  // As in Compare groups: drawing around cells is one way to choose either group.
  useArmedSelection(wb.key, !from || from.kind === 'selection' || follow?.kind === 'selection');
  const [problem, setProblem] = useState<string | null>(null);
  const job = useJob();

  const run = async () => {
    if (!from || !follow) return;
    setProblem(null);
    try {
      const [members, xy, within, groups, reader] = await job.prepare('Reading the positions', Promise.all([
        membership(handle, from, follow, selection.cells), readCoords(handle, coords),
        samples.column ? readSamples(handle, samples.column, 0) : undefined,
        column ? readGroups(handle, column) : undefined,
        storeReader(storeOf(wb.key)),
      ]));
      const target = members.map((m) => Number(m === 1));
      const followed = members.map((m) => Number(m === 2));
      const nTarget = target.reduce((sum, v) => sum + v, 0);
      if (!nTarget) throw new Error(`No ${unit}s are in ${groupLabel(from)}, so there is nothing to measure from.`);
      const distance = await job.run('distanceToNearest', { xy, target, samples: within?.codes });
      if (!distance) return;
      const { edges, band, sizes } = distanceBands(distance, followed, DISTANCE_BANDS);
      const name = freeName(`distance_to_${groupLabel(from)}`, handle.fields.obs.map((f) => f.name));
      await writeObsColumn(wb.key, handle, name, { kind: 'numeric', values: distance }, `distance to the nearest of ${groupLabel(from)}`);

      const distanceUnit = coordinateUnit(reader);
      const bands = bandNames(edges, distanceUnit);
      const tables: Record<string, KeptTable> = {};
      if (groups) {
        const counts = bands.map(() => new Float64Array(groups.categories.length));
        band.forEach((b, i) => { if (b >= 0 && groups.codes[i] >= 0) counts[b][groups.codes[i]]++; });
        const medians = groups.categories.map((_, g) => {
          const own = distance.filter((_, i) => band[i] >= 0 && groups.codes[i] === g).sort();
          return own.length ? own[own.length >> 1] : NaN;
        });
        tables.groups = {
          index: groups.categories,
          columns: { median_distance: Float64Array.from(medians), ...Object.fromEntries(counts.map((c, b) => [`band_${b + 1}`, c])) },
        };
      }
      if (handle.fields.has_x) {
        const expression = await job.prepare('Reading the expression matrix', readExpression(wb.key, handle, job.prepareProgress));
        const trends = await job.testGenes('distanceTrends', expression, { distance, band, sizes });
        if (!trends) return;
        tables.genes = {
          index: trends.map((t) => t.gene),
          columns: {
            spearman: Float64Array.from(trends, (t) => t.rho),
            fraction: Float64Array.from(trends, (t) => t.fraction),
            ...Object.fromEntries(bands.map((_, b) => [`band_${b + 1}`, Float32Array.from(trends, (t) => t.means[b])])),
          },
        };
      }
      const summary: DistanceSummary = {
        from: groupLabel(from), from_size: nTarget, follow: groupLabel(follow), followed: sizes.reduce((sum, v) => sum + v, 0),
        distance_column: name, unit: distanceUnit, group_column: groups ? column : null, coords, samples: within?.summary,
      };
      const kept = await keepResult(wb.key, handle.tableKey, {
        table: { index: bands, columns: { upper: Float64Array.from(edges), size: sizes } }, ...tables,
      }, {
        kind: 'distance',
        title: `Distance to ${summary.from}`,
        method: `Distance to the nearest ${unit}${within ? ` within each ${within.summary.column}` : ''}; Spearman's correlation of each gene with it`,
        about: `How far each ${unit} is from the nearest of ${summary.from}, and how ${summary.follow} change going away from it.`,
        parameters: { from: summary.from, follow: summary.follow, bands: bands.length, key_added: name, ...(within && { library_key: within.summary.column }) },
        summary,
      }, session?.displayName ?? '');
      openReport(kept.id);
    } catch (e) {
      setProblem(describeError(e));
    }
  };

  return (
    <div className="task-body">
      <p className="muted">
        How {unit}s and genes change going away from a cell type, or from a region you draw around on the tissue, such as a tumor's edge.
      </p>
      <GroupPicker handle={handle} wbKey={wb.key} value={from} onChange={setFrom} label="Distance from" allowRest={false} />
      <GroupPicker handle={handle} wbKey={wb.key} value={follow} onChange={setFollow} label={`${unit[0].toUpperCase()}${unit.slice(1)}s to follow`} allowRest />
      {(from?.kind === 'selection' || follow?.kind === 'selection') && !selection.cells?.length && (
        <p className="muted">Click around {unit}s on the tissue to select them, or pick groups from a column.</p>
      )}
      <ColumnSelect handle={handle} wbKey={wb.key} value={column} onChange={setColumn} label="Groups to count at each distance" />
      <SampleSelect handle={handle} samples={samples} unit={unit} />
      <JobStatus job={job} label="Measuring distances" />
      {problem && <p className="notice notice-danger">{problem}</p>}
      <button type="button" className="button button-primary" disabled={!from || !follow || samples.column === null || job.running} onClick={() => void run()}>Measure distance</button>
    </div>
  );
}
