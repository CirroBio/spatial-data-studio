import * as zarr from 'zarrita';
import { describe, expect, it } from 'vitest';
import { readTyped } from './zarrRead';

async function stored<D extends zarr.DataType>(dtype: D, data: zarr.TypedArray<D>, length: number) {
  const root = zarr.root(new Map<string, Uint8Array>());
  const arr = await zarr.create(root.resolve('a'), { shape: [length], chunkShape: [Math.max(1, length)], dtype });
  if (length) await zarr.set(arr, null, { data, shape: [length], stride: [1] });
  return root as unknown as Parameters<typeof readTyped>[0];
}

describe('readTyped', () => {
  it('reads booleans, 64-bit integers and numbers alike', async () => {
    const bools = new (zarr as { BoolArray: new (values: Iterable<boolean>) => zarr.TypedArray<'bool'> }).BoolArray([true, false, true]);
    expect(await readTyped(await stored('bool', bools, 3), 'a', Float32Array)).toEqual(Float32Array.of(1, 0, 1));
    expect(await readTyped(await stored('int64', BigInt64Array.of(3n, -1n), 2), 'a', Int32Array)).toEqual(Int32Array.of(3, -1));
    expect(await readTyped(await stored('float64', Float64Array.of(0.5), 1), 'a', Float32Array)).toEqual(Float32Array.of(0.5));
  });

  it('reads an array with nothing in it', async () => {
    expect(await readTyped(await stored('int8', new Int8Array(0), 0), 'a', Int32Array)).toEqual(new Int32Array(0));
  });
});
