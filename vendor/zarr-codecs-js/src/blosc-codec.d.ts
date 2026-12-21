import type { DecodeOnlyCodec, DecodeOnlyCodecConstructor } from "./codec.js";

export interface BloscCodec extends DecodeOnlyCodec {
  decode(data: Uint8Array): Promise<Uint8Array>;
}
declare const Blosc: DecodeOnlyCodecConstructor<BloscCodec>;
export default Blosc;
