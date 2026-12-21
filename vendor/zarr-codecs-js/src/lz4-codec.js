// numcodecs' LZ4 codec, decoding only, in the shape zarrita loads from "numcodecs/lz4": an app
// aliases that import here, or registers this class for "lz4" and "numcodecs.lz4".
import { decodeLZ4 } from "./lz4.js";

export default class LZ4 {
  static codecId = "lz4";

  static fromConfig() {
    return new LZ4();
  }

  encode() {
    throw new Error("zarr-codecs-js decodes LZ4 but doesn't encode it");
  }

  decode(data) {
    return decodeLZ4(data);
  }
}
