import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Engine, EngineClient } from './engine';
import { formatOf } from './formats';
import { Column, EngineReply, HostMessage, Lane, OpenedFile, ViewInit, ViewMessage } from './shared/protocol';
import { ViewEngine } from './viewEngine';
import { extract, pickRevision } from './git';

// Changes on disk are picked up once the file has been quiet this long
const DISK_CHANGE_MS = 500;

const EXPORT_FILTERS: Record<string, Record<string, string[]>> = {
    csv: { 'CSV': ['csv'] },
    parquet: { 'Parquet': ['parquet'] },
    json: { 'JSON': ['json'] },
    xlsx: { 'Excel workbook': ['xlsx'] },
};

export type ViewSource =
    | { kind: 'file'; uri: vscode.Uri }
    | { kind: 'sql'; title: string; sql: string; setup?: string[]; folder?: vscode.Uri };

/** One table view in a webview: a data file opened as `this`, or the results of a .sql file */
export class DataView implements EngineClient, vscode.Disposable {
    private readonly lanes: ViewEngine;
    /** Earlier versions extracted for comparing, deleted with the view */
    private readonly scratch: string[] = [];
    private file: OpenedFile | undefined;
    private problem: string | undefined;
    /** The open sheet is read with its mixed columns as text */
    private mixed = false;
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
                    await this.openFile(m.table, m.sheet);
                    this.post({ type: 'opened', file: this.file, problem: this.problem });
                }
                break;
            case 'export':
                await this.export(m.format, m.name, m.rows);
                break;
            case 'copy':
                await vscode.env.clipboard.writeText(m.text);
                vscode.window.setStatusBarMessage(`Copied ${m.what}`, 3000);
                break;
            case 'compare':
                await this.compare();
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
        const reply = await this.lanes.request(lane, method, params);
        // A sheet column that mixes text and numbers: open the sheet again with those columns as text
        if (!reply.ok && this.file?.format === 'xlsx' && !this.mixed && reply.error.message.includes('read_xlsx: Failed to parse cell')) {
            await this.openFile(undefined, this.file.sheet, true);
            this.post({ type: 'opened', file: this.file, problem: this.problem });
            return this.lanes.request(lane, method, params);
        }
        return reply;
    }

    private async sendInit() {
        let init: ViewInit;
        if (this.source.kind === 'file') {
            await this.openFile();
            init = {
                type: 'init', kind: 'file', title: path.basename(this.source.uri.fsPath),
                file: this.file, sql: 'SELECT * FROM this', problem: this.problem,
            };
        } else {
            await this.runSetup(this.source.setup ?? []);
            init = { type: 'init', kind: 'sql', title: this.source.title, sql: this.source.sql };
        }
        this.post(init);
    }

    private async openFile(table?: string, sheet?: string, mixed = false) {
        if (this.source.kind !== 'file') { return; }
        this.mixed = mixed;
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
        const reply = await this.lanes.request('main', 'open', { path: file, format, table, sheet, mixed });
        if (!reply.ok) {
            this.problem = reply.error.message;
            this.file = { name: path.basename(file), path: file, format, source: null };
            return;
        }
        const r = reply.result as Partial<OpenedFile>;
        if (!r.source) { this.problem = 'This database has no tables.'; }
        this.file = {
            name: path.basename(file), path: file, format, source: (r.source as string | null) ?? null,
            tables: r.tables, table: r.table, sheets: r.sheets, sheet: r.sheet, alias: r.alias,
        };
    }

    /** Opens an earlier git version of the file next to the current one, for the webview to compare */
    private async compare() {
        if (this.source.kind !== 'file' || !this.file) { return; }
        const file = this.source.uri.fsPath;
        try {
            const revision = await pickRevision(file);
            if (!revision) { return; }
            const old = path.join(this.engine.scratchDir(), `${crypto.randomUUID()}${path.extname(file)}`);
            this.scratch.push(old);
            await extract(file, revision.rev, old);
            const reply = await this.lanes.request('diff', 'open', { path: old, format: this.file.format, table: this.file.table, sheet: this.file.sheet, mixed: true });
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
                await this.openFile(this.file?.table, this.file?.sheet);
                this.post({ type: 'opened', file: this.file, problem: this.problem });
            }
            this.post({ type: 'reset' });
        })();
    }

    private async export(format: 'csv' | 'parquet' | 'json' | 'xlsx', name: string, rows: number) {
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
