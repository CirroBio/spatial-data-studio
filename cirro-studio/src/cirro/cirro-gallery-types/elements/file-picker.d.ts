import type { DataFile, Page } from "../client";
import { ListPicker } from "./picker";
export declare class CirroFilePicker extends ListPicker<DataFile> {
    protected readonly noun: [string, string];
    static get observedAttributes(): string[];
    get datasetId(): string | null;
    set datasetId(id: string | null);
    protected loadsOn(): string[];
    protected filtersOn(): string[];
    protected ready(): boolean;
    protected notReadyText(): string;
    protected key(f: DataFile): string;
    protected fetchPage(cursor: string | null): Promise<Page<DataFile>>;
    protected shown(f: DataFile): boolean;
    protected searchText(f: DataFile): string;
    protected renderOption(f: DataFile, option: HTMLElement): void;
}
