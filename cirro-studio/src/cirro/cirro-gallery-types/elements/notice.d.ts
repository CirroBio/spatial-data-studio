export declare const PICKER_NOTICE = "cirro-picker-notice";
export declare class CirroNotice extends HTMLElement {
    private value;
    private readonly root;
    constructor();
    static get observedAttributes(): string[];
    attributeChangedCallback(): void;
    get error(): unknown;
    set error(error: unknown);
    private render;
}
