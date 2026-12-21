// The codec shape zarrita loads from numcodecs: a class with codecId and fromConfig.
export interface DecodeOnlyCodec {
  encode(data: Uint8Array): never;
  decode(data: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

export interface DecodeOnlyCodecConstructor<C extends DecodeOnlyCodec> {
  readonly codecId: string;
  fromConfig(config?: unknown): C;
  new (): C;
}
