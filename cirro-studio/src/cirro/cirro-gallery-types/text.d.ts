export declare function adviceFor(error: unknown): {
    title: string;
    advice: string;
    code: string;
    message: string;
};
export declare function list(attribute: string | null): string[];
export declare function typeMatches(type: string, patterns: string[]): boolean;
export declare function shortType(type: string): string;
export declare function acceptMatches(path: string, accept: string | null): boolean;
export declare function formatBytes(bytes: number | null | undefined): string;
export declare function formatDate(iso: string | null | undefined): string;
