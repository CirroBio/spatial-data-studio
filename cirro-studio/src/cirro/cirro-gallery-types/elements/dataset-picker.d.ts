import type { Dataset, Page } from "../client";
import { ListPicker } from "./picker";
export declare class CirroDatasetPicker extends ListPicker<Dataset> {
    protected readonly noun: [string, string];
    static get observedAttributes(): string[];
    protected loadsOn(): string[];
    protected filtersOn(): string[];
    protected key(d: Dataset): string;
    protected fetchPage(cursor: string | null): Promise<Page<Dataset>>;
    protected shown(d: Dataset): boolean;
    protected unavailable(d: Dataset): string | null;
    protected searchText(d: Dataset): string;
    protected renderOption(d: Dataset, option: HTMLElement): void;
}
