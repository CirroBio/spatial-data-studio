// numcodecs' Blosc codec, decoding only, in the shape zarrita loads from "numcodecs/blosc": an app
// aliases that import here, or registers this class for "blosc" and "numcodecs.blosc".
import { decodeBlosc } from "./blosc.js";

export default class Blosc {
  static codecId = "blosc";

  // The configuration (cname, clevel, shuffle, blocksize) only matters for encoding: a frame's
  // header says how it was made.
  static fromConfig() {
    return new Blosc();
  }

  encode() {
    throw new Error("zarr-codecs-js decodes Blosc but doesn't encode it");
  }

  decode(data) {
    return decodeBlosc(data);
  }
}
