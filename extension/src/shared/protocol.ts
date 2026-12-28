// Messages between the extension host, the engine and the webviews.

/** Part of a query, in characters */
export interface Range {
    start: number;
    length: number;
}

export interface EngineError {
    /** `sql`: DuckDB rejected the query; `cancelled`: stopped on request; `request`: bad input; `crashed`: engine stopped */
    kind: 'sql' | 'cancelled' | 'request' | 'crashed' | 'init' | 'internal';
    message: string;
    /** The part of the query the error is about */
    position?: Range;
}

export type EngineReply =
    | { ok: true; result: Record<string, unknown>; body: Uint8Array }
    | { ok: false; error: EngineError };

export interface Column {
    name: string;
    /** DuckDB type name, e.g. BIGINT, VARCHAR, DECIMAL(10,2), TIMESTAMP */
    type: string;
}

/** A stored query result the grid pages through */
export interface QueryResult {
    name: string | null;
    rows: number;
    columns: Column[];
    /** Statements like PRAGMA or EXPLAIN aren't stored; all their rows come in the first page */
    direct: boolean;
    truncated?: boolean;
    ms: number;
}

export type Format = 'csv' | 'tsv' | 'parquet' | 'json' | 'xlsx' | 'sqlite' | 'duckdb';

/** A query that ran on a file */
export interface HistoryEntry {
    sql: string;
    rows: number;
    ms: number;
    /** The typed query, when `sql` adds sorting or filters picked in the table */
    base?: string;
}

/** What the engine opened as `this` */
export interface OpenedFile {
    name: string;
    path: string;
    format: Format;
    /** DuckDB SQL that reads it, e.g. read_csv('/data/orders.csv') */
    source: string | null;
    tables?: string[];
    table?: string;
    sheets?: string[];
    sheet?: string;
    /** Name SQLite and DuckDB files are attached under */
    alias?: string;
    /** The oldest DuckDB version that can open a DuckDB file, e.g. 2.0 */
    storage?: string;
    /** What people should know about how the file is read, e.g. columns that had to become text */
    notes?: string[];
    /** Lines that don't fit the table are left out; the engine's `rejects` lists them */
    skipsLines?: boolean;
}

/** Separate engine connections for one view, so paging never waits behind a slow query */
export type Lane = 'main' | 'filter' | 'peek' | 'page' | 'profile' | 'chart' | 'diff' | 'describe' | 'meta' | 'export';

export type ViewMessage =
    | { type: 'ready' }
    | { type: 'engine'; rid: number; lane: Lane; method: string; params: Record<string, unknown> }
    | { type: 'cancel'; lanes: Lane[] }
    | { type: 'openTable'; table?: string; sheet?: string }
    | { type: 'export'; format: 'csv' | 'parquet' | 'json' | 'xlsx' | 'geojson'; name: string; rows: number }
    /** Save a copy of the open DuckDB database that DuckDB 1.x can open, or in the 2.0 format */
    | { type: 'convert'; to: '1' | '2' }
    | { type: 'copy'; text: string; what: string }
    | { type: 'newFlow' }
    | { type: 'compare' }
    /** Rewrite the .sql file behind these results for DuckDB 2.0 and run it again */
    | { type: 'updateSql' }
    /** A query finished; it joins the file's history */
    | { type: 'ran'; entry: HistoryEntry }
    /** The workspace's data files, for suggestions */
    | { type: 'files'; rid: number }
    | { type: 'error'; message: string };

export interface ViewInit {
    type: 'init';
    kind: 'file' | 'sql';
    title: string;
    file?: OpenedFile;
    sql: string;
    /** Queries that ran on this file before, the latest first */
    history?: HistoryEntry[];
    /** Set when the file couldn't be opened */
    problem?: string;
}

export type HostMessage =
    | ViewInit
    | { type: 'reply'; rid: number; reply: EngineReply }
    | { type: 'files'; rid: number; files: string[] }
    | { type: 'opened'; file?: OpenedFile; problem?: string }
    | { type: 'reset' }
    | { type: 'run'; sql: string }
    /** An earlier version of the file, opened for comparison */
    | { type: 'compareWith'; label: string; source: string; columns: Column[] }
    | { type: 'compareFailed'; message: string };

/** Messages from the query builder webview */
export type FlowViewMessage =
    | { type: 'ready' }
    | { type: 'engine'; rid: number; lane: Lane; method: string; params: Record<string, unknown> }
    | { type: 'cancel'; lanes: Lane[] }
    /** The whole document text after an edit in the builder */
    | { type: 'edit'; text: string }
    | { type: 'pickFile'; rid: number }
    | { type: 'sourceInfo'; rid: number; file: string }
    | { type: 'runExport'; rid: number; setup: string[]; sql: string; file: string }
    | { type: 'openSql'; sql: string }
    | { type: 'copy'; text: string; what: string };

export type FlowHostMessage =
    | { type: 'init'; text: string; name: string; folder: string; separator: string; trusted: boolean }
    /** The document changed outside the builder (undo, redo, a text editor) */
    | { type: 'text'; text: string }
    | { type: 'reply'; rid: number; reply: EngineReply }
    | { type: 'picked'; rid: number; file?: string }
    | { type: 'sourceInfo'; rid: number; tables?: string[]; sheets?: string[]; error?: string }
    | { type: 'exported'; rid: number; ok: boolean };
