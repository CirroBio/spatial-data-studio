export { default as Blosc } from "./blosc-codec.js";
export { default as LZ4 } from "./lz4-codec.js";
export type { DecodeOnlyCodec, DecodeOnlyCodecConstructor } from "./codec.js";

export interface DecodeOptions {
  /** The most bytes a buffer may declare it decodes to. Default DEFAULT_MAX_BYTES (128 MiB). */
  maxBytes?: number;
}

export interface BloscHeader {
  typesize: number;
  nbytes: number;
  blocksize: number;
  compressor: "blosclz" | "lz4" | "snappy" | "zlib" | "zstd";
  memcpyed: boolean;
  shuffle: "noshuffle" | "shuffle" | "bitshuffle";
  split: boolean;
}

export declare const DEFAULT_MAX_BYTES: number;
export declare function decodeBlosc(bytes: Uint8Array, options?: DecodeOptions): Promise<Uint8Array>;
export declare function readBloscHeader(bytes: Uint8Array, maxBytes?: number): BloscHeader;
export declare function decodeLZ4(bytes: Uint8Array, options?: DecodeOptions): Uint8Array;
export declare function decodeLZ4Block(src: Uint8Array, start: number, end: number, dst: Uint8Array, dstStart: number, dstEnd: number): void;
