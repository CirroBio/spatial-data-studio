// A zarr store over a `.zarr.zip` read by range. Checkpoints are ZIP_STORED, so each
// zarr chunk is one entry whose bytes follow its local header unchanged.
//
// zarrita's own ZipFileStore reads an entry's 30-byte local header first and its bytes
// second: two dependent requests per chunk, and the coalescing reader then downloads the
// stretch between a whole array's headers twice. This store reads header and bytes in one
// range, so the chunks of an array requested together become a few large GETs.
import type { AbsolutePath, AsyncReadable, GetOptions, RangeQuery } from '@zarrita/storage';
import { unzip, type Reader, type ZipEntry } from 'unzipit';

const LOCAL_HEADER_BYTES = 30;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const STORED = 0;
const ZIP64_FIELD = 0x0001;
const ZIP64_OFFSET_BYTES = 8;

/** What a `getRange` may ask of the fetch behind it. zarrita types only the signal, but its
 *  FetchStore passes every option on to `fetch`, so a folder store honours these too. */
export interface RangeReadOptions extends GetOptions {
  cache?: RequestCache;
}

/** An unzipit reader that may act on the options a `getRange` was given. */
interface RangeReader extends Reader {
  read(offset: number, size: number, options?: RangeReadOptions): Promise<Uint8Array<ArrayBuffer>>;
}

// Holds most checkpoints' central directory, and often the root `zarr.json` their writer puts
// just before it. Longer costs a slow connection more than the round trip it saves.
const TAIL_BYTES = 256 * 1024;

/** Reads the end of the file once and answers from it. Opening a zip otherwise takes a
 * request for the end record, one for the directory it places (two more in a zip64), and
 * one for the root metadata, each waiting on the last. */
export class TailReader implements RangeReader {
  private tail: { at: number; bytes: Promise<Uint8Array<ArrayBuffer>> } | null = null;
  private length: Promise<number> | null = null;

  constructor(private readonly reader: RangeReader) {}

  // unzipit asks again for every compressed entry it reads.
  getLength(): Promise<number> {
    return this.length ??= this.open();
  }

  private async open(): Promise<number> {
    const length = await this.reader.getLength();
    const at = Math.max(0, length - TAIL_BYTES);
    const bytes = this.reader.read(at, length - at);
    this.tail = { at, bytes };
    bytes.catch(() => { this.tail = null; });
    return length;
  }

  async read(offset: number, size: number, options?: RangeReadOptions): Promise<Uint8Array<ArrayBuffer>> {
    if (!this.tail || offset + size <= this.tail.at) return this.reader.read(offset, size, options);
    const { at, bytes } = this.tail;
    if (offset >= at) return (await bytes).slice(offset - at, offset - at + size);
    // A directory longer than the tail starts before it.
    const [before, rest] = await Promise.all([this.reader.read(offset, at - offset, options), this.read(at, offset + size - at)]);
    const whole = new Uint8Array(before.length + rest.length);
    whole.set(before);
    whole.set(rest, before.length);
    return whole;
  }
}

export class ZipRangeStore implements Required<AsyncReadable> {
  private readonly entries: Promise<Record<string, ZipEntry>>;
  // Where each entry's bytes start: `start` as the central directory suggests, until its
  // local header has been `read`.
  private readonly dataStarts = new Map<string, { start: number; read: Promise<number> }>();

  constructor(private readonly reader: RangeReader) {
    this.entries = unzip(reader).then((info) => info.entries);
  }

  async get(key: AbsolutePath, options?: RangeReadOptions): Promise<Uint8Array | undefined> {
    const entry = (await this.entries)[key.slice(1)];
    if (!entry) return undefined;
    if (entry.compressionMethod !== STORED) return new Uint8Array(await entry.arrayBuffer());
    // The local header's extra field usually matches the central directory's in length,
    // or is shorter (a zip64 offset is only in the central record). Read that much; a
    // longer one costs a second read for the tail.
    const { relativeOffsetOfLocalHeader: at, extraFieldLength } = rawEntry(entry);
    const guess = LOCAL_HEADER_BYTES + entry.nameBytes.length + extraFieldLength + entry.compressedSize;
    const bytes = await this.reader.read(at, guess, options);
    const start = dataStart(bytes, key);
    const end = start + entry.compressedSize;
    if (end <= bytes.length) return bytes.subarray(start, end);
    const tail = await this.reader.read(at + bytes.length, end - bytes.length, options);
    const whole = new Uint8Array(entry.compressedSize);
    whole.set(bytes.subarray(start));
    whole.set(tail, bytes.length - start);
    return whole;
  }

  async getRange(key: AbsolutePath, range: RangeQuery, options?: RangeReadOptions): Promise<Uint8Array | undefined> {
    const entry = (await this.entries)[key.slice(1)];
    if (!entry) return undefined;
    if (entry.compressionMethod !== STORED) {
      const bytes = new Uint8Array(await entry.arrayBuffer());
      return 'suffixLength' in range
        ? bytes.slice(-range.suffixLength)
        : bytes.slice(range.offset, range.offset + range.length);
    }
    const readFrom = (start: number) => ('suffixLength' in range
      ? this.reader.read(start + entry.compressedSize - range.suffixLength, range.suffixLength, options)
      : this.reader.read(start + range.offset, range.length, options));
    const place = this.dataStartOf(key, entry);
    // Asked for with the header rather than after it, and again if the header says otherwise.
    const { start: guess } = place;
    const [start, bytes] = await Promise.all([place.read, readFrom(guess)]);
    return start === guess ? bytes : readFrom(start);
  }

  // A sharded image reads many ranges of one entry; its header is read once for all.
  private dataStartOf(key: AbsolutePath, entry: ZipEntry): { start: number; read: Promise<number> } {
    const known = this.dataStarts.get(key);
    if (known) return known;
    const { relativeOffsetOfLocalHeader: at, extraFields } = rawEntry(entry);
    // The local header has the central record's extra fields, but not the one that holds
    // only the offset of an entry past the reach of the 32-bit field.
    const extra = extraFields.filter((f) => f.id !== ZIP64_FIELD || f.data.length !== ZIP64_OFFSET_BYTES);
    const nameEnd = LOCAL_HEADER_BYTES + entry.nameBytes.length;
    const read = this.reader.read(at, LOCAL_HEADER_BYTES).then((header) => at + dataStart(header, key));
    const place = { start: at + extra.reduce((n, f) => n + 4 + f.data.length, nameEnd), read };
    this.dataStarts.set(key, place);
    read.then((start) => { place.start = start; }, () => this.dataStarts.delete(key));
    return place;
  }
}

// unzipit keeps an entry's offset in the zip private; zarrita's ZipFileStore reads the
// same field. The version is pinned (package.json) so the shape can't move under us.
function rawEntry(entry: ZipEntry): {
  relativeOffsetOfLocalHeader: number;
  extraFieldLength: number;
  extraFields: { id: number; data: Uint8Array }[];
} {
  const raw = entry['_rawEntry'];
  if (typeof raw?.relativeOffsetOfLocalHeader !== 'number') {
    throw new Error('This version of unzipit does not expose zip entry offsets.');
  }
  return raw;
}

// Offset of an entry's bytes from the start of its local header, read from the header.
function dataStart(header: Uint8Array, key: string): number {
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (header.length < LOCAL_HEADER_BYTES || view.getUint32(0, true) !== LOCAL_HEADER_SIGNATURE) {
    throw new Error(`No zip local header where the central directory places ${key}.`);
  }
  return LOCAL_HEADER_BYTES + view.getUint16(26, true) + view.getUint16(28, true);
}
