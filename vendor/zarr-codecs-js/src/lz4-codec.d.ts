import type { DecodeOnlyCodec, DecodeOnlyCodecConstructor } from "./codec.js";

export interface LZ4Codec extends DecodeOnlyCodec {
  decode(data: Uint8Array): Uint8Array;
}
declare const LZ4: DecodeOnlyCodecConstructor<LZ4Codec>;
export default LZ4;
