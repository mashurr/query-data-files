import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { queryableFiles } from './dataFiles';
import { Engine, EngineClient } from './engine';
import { formatOf } from './formats';
import { addToHistory, historyOf } from './history';
import { Column, EngineReply, HostMessage, Lane, OpenedFile, ViewInit, ViewMessage } from './shared/protocol';
import { Repair, isUtf8, repairFor, toUtf8 } from './repair';
import { ViewEngine } from './viewEngine';
import { extract, pickRevision } from './git';

// Changes on disk are picked up once the file has been quiet this long
const DISK_CHANGE_MS = 500;

const EXPORT_FILTERS: Record<string, Record<string, string[]>> = {
    csv: { 'CSV': ['csv'] },
    parquet: { 'Parquet': ['parquet'] },
    json: { 'JSON': ['json'] },
    xlsx: { 'Excel workbook': ['xlsx'] },
    geojson: { 'GeoJSON': ['geojson'] },
};

export type ViewSource =
    | { kind: 'file'; uri: vscode.Uri }
    | { kind: 'sql'; title: string; sql: string; setup?: string[]; folder?: vscode.Uri; update?: () => Promise<void> };

/** One table view in a webview: a data file opened as `this`, or the results of a .sql file */
export class DataView implements EngineClient, vscode.Disposable {
    private readonly lanes: ViewEngine;
    /** Earlier versions to compare with and converted copies, deleted with the view */
    private readonly scratch: string[] = [];
    private file: OpenedFile | undefined;
    private problem: string | undefined;
    /** What it took to read the file as it is now on disk */
    private readonly repairs = new Set<Repair>();
    /** A UTF-8 copy, when the file itself is in another encoding */
    private readFrom: string | undefined;
    private ready = false;
    private readonly disposables: vscode.Disposable[] = [];
    private changeTimer: NodeJS.Timeout | undefined;
    private disposed = false;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly engine: Engine,
        private readonly webview: vscode.Webview,
        private source: ViewSource,
    ) {
        webview.options = {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'out'), vscode.Uri.joinPath(context.extensionUri, 'media')],
        };
        webview.html = this.html();
        this.lanes = new ViewEngine(engine);
        this.disposables.push(
            this.lanes,
            webview.onDidReceiveMessage((m: ViewMessage) => this.receive(m)),
            engine.register(this),
        );
        if (source.kind === 'file') {
            const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(
                vscode.Uri.file(path.dirname(source.uri.fsPath)), path.basename(source.uri.fsPath)));
            const changed = () => {
                clearTimeout(this.changeTimer);
                this.changeTimer = setTimeout(() => this.reopen(), DISK_CHANGE_MS);
            };
            this.disposables.push(watcher, watcher.onDidChange(changed), watcher.onDidCreate(changed));
        }
    }

    /** Shows new SQL, e.g. when a .sql file runs again into the same results view */
    async run(sql: string, title: string, setup: string[] = []) {
        if (this.source.kind === 'sql') {
            this.source = { ...this.source, sql, title, setup };
        }
        await this.runSetup(setup);
        this.post({ type: 'run', sql });
    }

    /** Statements before the last one in a selection (ATTACH, CREATE TEMP TABLE…) run first, on the same connection */
    private async runSetup(statements: string[]) {
        for (const sql of statements) {
            const reply = await this.lanes.request('main', 'query', { sql, name: 'setup' });
            if (!reply.ok) {
                vscode.window.showErrorMessage(`A statement before the query failed: ${reply.error.message}`);
                return;
            }
        }
    }

    private post(message: HostMessage) {
        if (!this.disposed) { void this.webview.postMessage(message); }
    }

    private async receive(m: ViewMessage) {
        switch (m.type) {
            case 'ready':
                this.ready = true;
                await this.sendInit();
                break;
            case 'engine':
                this.post({ type: 'reply', rid: m.rid, reply: await this.request(m.lane, m.method, m.params) });
                break;
            case 'cancel':
                await this.lanes.cancel(m.lanes);
                break;
            case 'openTable':
                if (this.source.kind === 'file') {
                    this.repairs.clear();
                    await this.openFile(m.table, m.sheet);
                    this.post({ type: 'opened', file: this.file, problem: this.problem });
                }
                break;
            case 'export':
                await this.export(m.format, m.name, m.rows);
                break;
            case 'convert':
                await this.convert(m.to);
                break;
            case 'copy':
                await vscode.env.clipboard.writeText(m.text);
                vscode.window.setStatusBarMessage(`Copied ${m.what}`, 3000);
                break;
            case 'compare':
                await this.compare();
                break;
            case 'ran':
                if (this.source.kind === 'file') { addToHistory(this.context.workspaceState, this.source.uri, m.entry); }
                break;
            case 'updateSql':
                if (this.source.kind === 'sql') { await this.source.update?.(); }
                break;
            case 'files':
                this.post({ type: 'files', rid: m.rid, files: await queryableFiles() });
                break;
            case 'newFlow':
                if (this.source.kind === 'file') { await vscode.commands.executeCommand('queryDataFiles.newFlow', this.source.uri); }
                break;
            case 'error':
                vscode.window.showErrorMessage(m.message);
                break;
        }
    }

    private async request(lane: Lane, method: string, params: Record<string, unknown>): Promise<EngineReply> {
        let reply = await this.lanes.request(lane, method, params);
        // A file DuckDB can't read as it is: open it again the way its message calls for
        while (!reply.ok && lane === 'main' && this.file?.source) {
            const repair = repairFor(this.file.format, this.readFrom ?? this.file.path, reply.error.message);
            if (!repair || this.repairs.has(repair)) { break; }
            const before = this.file;
            await this.addRepair(repair);
            await this.openFile(undefined, before.sheet);
            if (this.problem) {
                // The first message says more about the file than a failed repair
                this.problem = undefined;
                this.file = before;
                break;
            }
            this.post({ type: 'opened', file: this.file });
            reply = await this.lanes.request(lane, method, params);
        }
        return reply;
    }

    private async addRepair(repair: Repair) {
        this.repairs.add(repair);
        // Leaving out bad lines would also leave out every line DuckDB can't decode
        if (repair === 'lines' && this.source.kind === 'file' && !this.repairs.has('encoding') && !await isUtf8(this.source.uri.fsPath)) {
            this.repairs.add('encoding');
        }
    }

    private async sendInit() {
        let init: ViewInit;
        if (this.source.kind === 'file') {
            await this.openFile();
            init = {
                type: 'init', kind: 'file', title: path.basename(this.source.uri.fsPath),
                file: this.file, sql: 'SELECT * FROM this', problem: this.problem,
                history: historyOf(this.context.workspaceState, this.source.uri),
            };
        } else {
            await this.runSetup(this.source.setup ?? []);
            init = { type: 'init', kind: 'sql', title: this.source.title, sql: this.source.sql };
        }
        this.post(init);
    }

    private async openFile(table?: string, sheet?: string) {
        if (this.source.kind !== 'file') { return; }
        const file = this.source.uri.fsPath;
        this.problem = undefined;
        const format = formatOf(file);
        if (!format) {
            this.problem = 'This file isn\'t a SQLite or DuckDB database, so it can\'t be opened as a table.';
            this.file = undefined;
            return;
        }
        if (!fs.existsSync(file)) {
            this.problem = 'This file no longer exists.';
            this.file = undefined;
            return;
        }
        await this.engine.allow(file).catch(() => undefined);
        const notes: string[] = [];
        this.readFrom = undefined;
        let reply: EngineReply;
        for (;;) {
            if (this.repairs.has('encoding') && !this.readFrom) {
                const copy = this.scratchFile(file);
                try {
                    notes.push(`This file isn't UTF-8, so it's read as ${await toUtf8(file, copy)}.`);
                    this.readFrom = copy;
                } catch (err) {
                    this.problem = `Couldn't convert this file to UTF-8: ${err instanceof Error ? err.message : err}`;
                    return;
                }
            }
            const from = this.readFrom ?? file;
            reply = await this.lanes.request('main', 'open', { path: from, format, table, sheet, repairs: [...this.repairs] });
            const repair = reply.ok ? undefined : repairFor(format, from, reply.error.message);
            if (!repair || this.repairs.has(repair)) { break; }
            await this.addRepair(repair);
        }
        if (!reply.ok) {
            this.problem = reply.error.message;
            this.file = { name: path.basename(file), path: file, format, source: null };
            return;
        }
        const r = reply.result as Partial<OpenedFile>;
        if (!r.source) { this.problem = 'This database has no tables.'; }
        this.file = {
            name: path.basename(file), path: file, format, source: (r.source as string | null) ?? null,
            tables: r.tables, table: r.table, sheets: r.sheets, sheet: r.sheet, alias: r.alias, storage: r.storage,
            notes: [...notes, ...(r.notes ?? [])], skipsLines: this.repairs.has('lines') && format !== 'json',
        };
    }

    /** A temporary file deleted with the view */
    private scratchFile(like: string): string {
        const file = path.join(this.engine.scratchDir(), `${crypto.randomUUID()}${path.extname(like)}`);
        this.scratch.push(file);
        return file;
    }

    /** Opens an earlier git version of the file next to the current one, for the webview to compare */
    private async compare() {
        if (this.source.kind !== 'file' || !this.file) { return; }
        const file = this.source.uri.fsPath;
        try {
            const revision = await pickRevision(file);
            if (!revision) { return; }
            let old = this.scratchFile(file);
            await extract(file, revision.rev, old);
            // The earlier version is read the way the current one is; a sheet is always checked, as reading it is quick
            const repairs = new Set(this.repairs);
            if (this.file.format === 'xlsx') { repairs.add('types'); }
            if (repairs.has('encoding')) {
                const copy = this.scratchFile(file);
                await toUtf8(old, copy);
                old = copy;
            }
            const reply = await this.lanes.request('diff', 'open', { path: old, format: this.file.format, table: this.file.table, sheet: this.file.sheet, repairs: [...repairs] });
            if (!reply.ok) { throw new Error(`That version can't be read: ${reply.error.message}`); }
            const source = reply.result.source as string | null;
            if (!source) { throw new Error(`That version has no ${this.file.table ? `table ${this.file.table}` : 'data'}.`); }
            const described = await this.lanes.request('diff', 'describe', { sql: `SELECT * FROM ${source}` });
            if (!described.ok) { throw new Error(described.error.message); }
            this.post({ type: 'compareWith', label: revision.label, source, columns: described.result.columns as Column[] });
        } catch (err) {
            this.post({ type: 'compareFailed', message: err instanceof Error ? err.message : String(err) });
        }
    }

    /** After an engine restart or a change on disk: open the file again and re-run the query */
    reopen() {
        if (!this.ready || this.disposed) { return; }
        void (async () => {
            if (this.source.kind === 'file') {
                this.repairs.clear();
                await this.openFile(this.file?.table, this.file?.sheet);
                this.post({ type: 'opened', file: this.file, problem: this.problem });
            }
            this.post({ type: 'reset' });
        })();
    }

    private async export(format: 'csv' | 'parquet' | 'json' | 'xlsx' | 'geojson', name: string, rows: number) {
        const base = this.source.kind === 'file'
            ? path.basename(this.source.uri.fsPath, path.extname(this.source.uri.fsPath)) + '-result'
            : 'query-result';
        const folder = this.source.kind === 'file' ? vscode.Uri.file(path.dirname(this.source.uri.fsPath))
            : this.source.folder ?? vscode.workspace.workspaceFolders?.[0]?.uri;
        const target = await vscode.window.showSaveDialog({
            defaultUri: folder ? vscode.Uri.joinPath(folder, `${base}.${format}`) : undefined,
            filters: EXPORT_FILTERS[format],
            saveLabel: 'Export',
        });
        if (!target) { return; }
        const scratch = path.join(this.engine.scratchDir(), `${crypto.randomUUID()}.${format}`);
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Exporting ${rows.toLocaleString()} rows…` }, async () => {
            const reply = await this.lanes.request('page', 'export', { name, format, path: scratch });
            if (!reply.ok) {
                vscode.window.showErrorMessage(`Export failed: ${reply.error.message}`);
                return;
            }
            try {
                await vscode.workspace.fs.copy(vscode.Uri.file(scratch), target, { overwrite: true });
                vscode.window.setStatusBarMessage(`Exported ${rows.toLocaleString()} rows to ${path.basename(target.fsPath)}`, 5000);
            } catch (err) {
                vscode.window.showErrorMessage(`Couldn't write ${target.fsPath}: ${err instanceof Error ? err.message : err}`);
            } finally {
                fs.rm(scratch, { force: true }, () => undefined);
            }
        });
    }

    /** Saves a copy of the open database that DuckDB 1.x can open, or one in the 2.0 format */
    private async convert(to: '1' | '2') {
        if (this.source.kind !== 'file') { return; }
        const file = this.source.uri.fsPath, extension = path.extname(file);
        const target = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(path.join(path.dirname(file), `${path.basename(file, extension)}-duckdb${to}${extension}`)),
            filters: { 'DuckDB database': ['duckdb', 'db'] },
            saveLabel: 'Save Copy',
        });
        if (!target) { return; }
        if (target.fsPath === file) {
            vscode.window.showErrorMessage('Choose another name for the copy: the database itself is open.');
            return;
        }
        const scratch = this.scratchFile(file), name = path.basename(target.fsPath);
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Saving ${name}…` }, async () => {
            const reply = await this.lanes.request('export', 'convert', { path: file, target: scratch, to });
            if (!reply.ok) {
                vscode.window.showErrorMessage(`The copy wasn't saved: ${reply.error.message.split('\n')[0]}`);
                return;
            }
            try {
                await vscode.workspace.fs.rename(vscode.Uri.file(scratch), target, { overwrite: true });
            } catch (err) {
                vscode.window.showErrorMessage(`Couldn't write ${target.fsPath}: ${err instanceof Error ? err.message : err}`);
                return;
            }
            vscode.window.showInformationMessage(`Saved ${name}. DuckDB ${reply.result.version} and later can open it.`, 'Open')
                .then(choice => { if (choice) { void vscode.commands.executeCommand('queryDataFiles.open', target); } });
        });
    }

    private html(): string {
        const nonce = crypto.randomBytes(16).toString('base64');
        const script = this.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'out', 'data.js'));
        const style = this.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'data.css'));
        const csp = [
            'default-src \'none\'',
            `style-src ${this.webview.cspSource}`,
            `script-src 'nonce-${nonce}'`,
        ].join('; ');
        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link rel="stylesheet" href="${style}">
</head>
<body>
    <div id="app"></div>
    <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
    }

    dispose() {
        if (this.disposed) { return; }
        this.disposed = true;
        clearTimeout(this.changeTimer);
        for (const d of this.disposables) { d.dispose(); }
        for (const file of this.scratch) { fs.rm(file, { force: true }, () => undefined); }
    }
}
