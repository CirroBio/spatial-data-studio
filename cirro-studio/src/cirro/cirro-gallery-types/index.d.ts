import { type GalleryClient } from "./client";
import { CirroDatasetPicker } from "./elements/dataset-picker";
import { CirroFilePicker } from "./elements/file-picker";
import { CirroNotice } from "./elements/notice";
export * from "./client";
export { CirroDatasetPicker } from "./elements/dataset-picker";
export { CirroFilePicker } from "./elements/file-picker";
export { CirroNotice } from "./elements/notice";
export { acceptMatches, adviceFor, formatBytes, formatDate, shortType, typeMatches } from "./text";
export declare const VERSION = "0.1.0";
export declare const gallery: GalleryClient;
export declare const call: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
declare global {
    interface HTMLElementTagNameMap {
        "cirro-notice": CirroNotice;
        "cirro-dataset-picker": CirroDatasetPicker;
        "cirro-file-picker": CirroFilePicker;
    }
}
