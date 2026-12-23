import { Float32, Int32, tableFromArrays, tableToIPC, tableFromIPC, vectorFromArray } from 'apache-arrow';
import { describe, expect, it } from 'vitest';
import { columnValues } from './useArrowPositions';

describe('columnValues', () => {
  it('reads a column without nulls', () => {
    const table = tableFromIPC(tableToIPC(tableFromArrays({ d0: new Float32Array([1.5, -2]), code: new Int32Array([3, -1]) })));
    expect([...Array.from(columnValues(table.getChild('d0')!))]).toEqual([1.5, -2]);
    expect([...Array.from(columnValues(table.getChild('code')!))]).toEqual([3, -1]);
  });

  it('reads a null as NaN, and a 64-bit integer as a number', () => {
    expect(Array.from(columnValues(vectorFromArray([1, null, 3], new Float32())))).toEqual([1, NaN, 3]);
    expect(Array.from(columnValues(vectorFromArray([null, 2], new Int32())))).toEqual([NaN, 2]);
    expect(Array.from(columnValues(vectorFromArray([7n, 8n])))).toEqual([7, 8]);
  });
});
