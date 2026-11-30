export declare const PROTOCOL_VERSIONS: number[];
export type ErrorCode = "denied" | "needs-login" | "no-permission" | "not-found" | "unsupported" | "failed" | "not-in-gallery";
export declare class GalleryError extends Error {
    readonly code: ErrorCode;
    constructor(code: ErrorCode, message: string);
}
export interface Context {
    project: {
        id: string;
        name: string;
    };
    app: {
        datasetId: string;
        projectId: string;
        name: string;
        folders: string[];
        publishedAt: string | null;
        publishedBy: string;
    };
    user: {
        loggedIn: boolean;
        name: string;
    };
    tenant: {
        name: string;
        url: string;
    };
    sandbox: {
        base: string;
    };
    functions: string[];
}
export interface Dataset {
    id: string;
    projectId: string;
    name: string;
    description: string;
    type: string;
    tags: string[];
    status: string;
    createdBy: string;
    createdAt: string | null;
    sources: string[];
}
export interface DatasetDetail extends Dataset {
    fileCount: number | null;
    totalSizeBytes: number | null;
    sharedFrom: {
        id: string;
        name: string;
    } | null;
}
export interface DataFile {
    path: string;
    size: number;
}
export interface Page<T> {
    items: T[];
    cursor: string | null;
}
export interface FilePage extends Page<DataFile> {
    total: number | null;
}
export interface ProjectSummary {
    id: string;
    name: string;
    description: string;
}
export interface ShareSummary {
    id: string;
    name: string;
    description: string;
    type: "published" | "subscribed" | "available";
    fromProject: {
        id: string;
        name: string;
    };
    projects: {
        id: string;
        name: string;
    }[] | null;
    conditions: {
        field: string;
        value: string;
    }[] | null;
}
export interface Sheet {
    id: string;
    name: string;
    description: string;
    namespace: string;
    table: string;
    type: "table" | "view";
    status: string;
    rows: number | null;
    tags: string[];
    updatedAt: string | null;
}
export interface QueryResult {
    columns: {
        name: string;
        type: string;
    }[];
    rows: unknown[][];
    total: number;
    cursor: string | null;
}
export interface DatasetRef {
    datasetId: string;
    projectId?: string;
}
export interface EmbeddedApp {
    url: string;
    name: string;
    datasetId: string;
    problems: string[];
}
export interface FileRef extends DatasetRef {
    path: string;
}
export interface NewFile {
    path: string;
    data: Blob | ArrayBuffer | ArrayBufferView | string;
}
export interface NewDataset {
    name: string;
    description?: string;
    tags?: string[];
    type?: string;
    projectId?: string;
    files: NewFile[];
}
export interface CreatedDataset {
    id: string;
    projectId: string;
    name: string;
    type: string;
    tags: string[];
    files: number;
}
export interface Pipeline {
    id: string;
    name: string;
    description: string;
    category: string;
    documentationUrl: string;
    runsOn: string[];
    usesSampleSheet: boolean;
    allowMultipleSources: boolean;
}
export interface NewRun {
    processId: string;
    name: string;
    datasetIds: string[];
    params?: Record<string, unknown>;
    description?: string;
    tags?: string[];
    projectId?: string;
}
export interface RunStatus {
    datasetId: string;
    status: string;
    statusMessage: string;
    tasks: {
        name: string;
        status: string;
        statusMessage: string;
        exitCode: number | null;
        startedAt: string | null;
        stoppedAt: string | null;
    }[];
}
export interface ReadOptions {
    range?: [number, number?];
    signal?: AbortSignal;
}
interface Endpoint {
    target: {
        postMessage(message: unknown, targetOrigin: string): void;
    } | null;
    self: Pick<Window, "addEventListener">;
    fetch: typeof fetch;
}
export declare class GalleryClient {
    private readonly endpoint;
    private readonly waiting;
    private readonly prefix;
    private nextId;
    private ready?;
    private contextP?;
    constructor(endpoint: Endpoint);
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
    private send;
    hello(): Promise<{
        version: number;
        versions: number[];
    }>;
    context(): Promise<Context>;
    supports(method: string): Promise<boolean>;
    listDatasets(params?: {
        projectId?: string;
        limit?: number;
        cursor?: string | null;
    }): Promise<Page<Dataset>>;
    listAllDatasets(params?: {
        projectId?: string;
        max?: number;
    }): Promise<Dataset[]>;
    getDataset(ref: DatasetRef): Promise<DatasetDetail>;
    listFiles(params: DatasetRef & {
        limit?: number;
        cursor?: string | null;
    }): Promise<FilePage>;
    listAllFiles(params: DatasetRef & {
        max?: number;
    }): Promise<DataFile[]>;
    fileUrl(ref: FileRef): Promise<string>;
    readText(ref: FileRef, options?: ReadOptions): Promise<string>;
    readJson<T = unknown>(ref: FileRef, options?: ReadOptions): Promise<T>;
    readBytes(ref: FileRef, options?: ReadOptions): Promise<Uint8Array>;
    readBlob(ref: FileRef, options?: ReadOptions): Promise<Blob>;
    fetchFile(ref: FileRef, options?: ReadOptions): Promise<Response>;
    createDataset(dataset: NewDataset): Promise<CreatedDataset>;
    updateDataset(params: DatasetRef & {
        name?: string;
        description?: string;
        tags?: string[];
    }): Promise<DatasetDetail>;
    deleteDataset(ref: DatasetRef): Promise<null>;
    listProcesses(params?: {
        forType?: string;
    }): Promise<Pipeline[]>;
    getProcessParameters(processId: string): Promise<{
        form: Record<string, unknown>;
        ui: Record<string, unknown>;
    }>;
    runAnalysis(run: NewRun): Promise<{
        id: string;
        projectId: string;
        name: string;
        processId: string;
    }>;
    getAnalysisStatus(ref: DatasetRef): Promise<RunStatus>;
    getAnalysisLogs(ref: DatasetRef): Promise<{
        lines: {
            time: string | null;
            message: string;
        }[];
        truncated: boolean;
    }>;
    stopAnalysis(ref: DatasetRef): Promise<null>;
    pickDataset(options?: {
        title?: string;
        projectId?: string;
        anyProject?: boolean;
        types?: string[];
        multiple?: false;
    }): Promise<Dataset>;
    pickDataset(options: {
        title?: string;
        projectId?: string;
        anyProject?: boolean;
        types?: string[];
        multiple: true;
    }): Promise<Dataset[]>;
    pickProject(options?: {
        title?: string;
    }): Promise<{
        id: string;
        name: string;
    }>;
    embed(ref: DatasetRef): Promise<EmbeddedApp>;
    openApp(ref: DatasetRef): Promise<null>;
    openUrl(url: string): Promise<null>;
    openWorkspace(params: {
        workspaceId: string;
        projectId?: string;
    }): Promise<null>;
    listProjects(): Promise<Page<ProjectSummary>>;
    listShares(params?: {
        projectId?: string;
    }): Promise<Page<ShareSummary>>;
    readonly sheets: {
        list: (params?: {
            projectId?: string;
        }) => Promise<Page<Sheet>>;
        query: (sql: string, params?: {
            projectId?: string;
            limit?: number;
            cursor?: string | null;
        }) => Promise<QueryResult>;
    };
    readonly storage: {
        get: <T = unknown>(key: string) => Promise<T | null>;
        set: (key: string, value: unknown) => Promise<null>;
        remove: (key: string) => Promise<null>;
        keys: () => Promise<string[]>;
    };
}
export declare function openLinksInGallery(client?: Pick<GalleryClient, "openUrl">, doc?: Document): () => void;
export declare function getGallery(): GalleryClient;
export {};
