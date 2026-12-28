// The table view: a SQL bar over a virtual grid. Clicks in the grid (sort, filter,
// hide) become SQL in the bar, so the query on screen is always the one that ran.

import { withEntry } from '../../src/shared/history';
import { tablePath } from '../../src/shared/names';
import { isOldSqlError, updateSql } from '../../src/shared/oldSql';
import { Column, EngineError, HistoryEntry, HostMessage, OpenedFile, QueryResult } from '../../src/shared/protocol';
import { formatCount, formatMs, h } from '../shared/dom';
import { applyFix, explain } from '../shared/explain';
import { showMenu } from '../shared/menu';
import { ProgressBar } from '../shared/progress';
import { cancel, engine, loadState, onHostMessage, post, saveState, workspaceFiles } from '../shared/rpc';
import { SqlEditor } from '../shared/sqlEditor';
import { SuggestBox } from '../shared/suggestBox';
import { ident, literal, trimStatement, valueLiteral } from '../shared/sqltext';
import { Decoded, decode, formatValue } from '../shared/values';
import { ChartSettings, ChartView, Pick, isIdLike } from './chart';
import { DiffView } from './diff';
import { edgeText, openFilter } from './filterPanel';
import { CellPanel } from './cellPanel';
import { copyCells } from './clipboard';
import { ColumnFinder, FoundColumn } from './columnFinder';
import { CellRange, CellRef, Grid, PAGE_ROWS } from './grid';
import { Profile, computeProfiles, kindOf, resultTable } from './profile';
import { Filter, Refinements, compose, describe, isHeaderFilter, noRefinements } from './refine';

const DEFAULT_SQL = 'SELECT * FROM this';
const COPY_ROWS = 1000;
const MAX_SQL_ROWS = 12;
const SELECTION_MS = 120;
const MAX_TOTALS = 3;
/** From this many columns on, a table rarely fits the screen and gets the Find column box */
const MANY_COLUMNS = 10;

type View = 'table' | 'chart' | 'changes';

/** DuckDB 1.x can't open databases stored the 2.0 way */
const isNewStorage = (version: string) => Number(version.split('.')[0]) >= 2;

interface Saved {
    key: string;
    base: string;
    refine: Refinements;
    view?: View;
    chart?: ChartSettings;
}

/** Lines of the file that don't fit the table */
interface Rejects {
    total: number;
    lines: { line: number; text: string | null; why: string | null }[];
}

interface Shown {
    result: QueryResult;
    types: Decoded['types'];
}

class App {
    private kind: 'file' | 'sql' = 'file';
    private key = '';
    private file: OpenedFile | undefined;
    private base = DEFAULT_SQL;
    private refine: Refinements = noRefinements();
    private shown: Shown | undefined;
    private running = false;
    private token = 0;
    private timer = 0;
    private view: View = 'table';
    private chartSettings: ChartSettings = { type: 'auto' };
    private profiles: (Profile | undefined)[] = [];
    /** Columns of `this`, whatever the query on screen selects */
    private fileColumns: Column[] = [];
    /** Queries that ran on this file, the latest first */
    private history: HistoryEntry[] = [];
    private readonly described = new Map<string, Promise<Column[]>>();

    private readonly title = h('span', { className: 'title' });
    private readonly picker = h('select', { className: 'picker', 'aria-label': 'Table' });
    private readonly meta = h('span', { className: 'meta' });
    /** Which DuckDB versions can open the file */
    private readonly storage = h('span', { className: 'meta', hidden: true });
    private readonly exportButton = h('button', { className: 'secondary', text: 'Export ▾', title: 'Save or copy the result' });
    private readonly flowButton = h('button', { className: 'secondary', text: 'Query Builder', title: 'Open in the Query Builder: start a query flow that reads this file' });
    private readonly compareButton = h('button', { className: 'secondary', text: 'Compare…', title: 'Compare with Git: see rows added, removed and changed since an earlier commit' });
    private readonly sqlBox = h('textarea', { className: 'sql', spellcheck: 'false', 'aria-label': 'SQL query', rows: 1 });
    private readonly editor = new SqlEditor(this.sqlBox);
    private readonly historyButton = h('button', { className: 'secondary', text: 'History ▾', title: 'Queries you ran on this file', hidden: true });
    private readonly runButton = h('button', { className: 'primary', text: 'Run', title: 'Run the query (Ctrl+Enter)' });
    private readonly status = h('span', { className: 'status', role: 'status', 'aria-live': 'polite' });
    private readonly progress = new ProgressBar('main');
    private readonly finder = new ColumnFinder({
        columns: () => this.allColumns(),
        show: name => this.showColumn(name),
        toggle: (name, hidden) => this.setHidden(name, hidden),
    });
    /** A hidden column to go to once the query that shows it is done */
    private columnToShow: string | undefined;
    private readonly chips = h('div', { className: 'chips' });
    private readonly message = h('div', { className: 'message', hidden: true });
    /** How the file had to be read, e.g. lines that were left out */
    private readonly notice = h('div', { className: 'notice', role: 'status', hidden: true });
    private readonly tabs = h('div', { className: 'tabs', role: 'tablist', 'aria-label': 'View' });
    private readonly gridHost = h('div', { className: 'content', role: 'tabpanel' });
    /** What's selected in the table: its size and totals */
    private readonly selectionBar = h('div', { className: 'selection-bar', hidden: true });
    private selectionTimer = 0;
    private readonly cellPanel = new CellPanel(() => this.gridHost.focus());
    private readonly tableHost = h('div', { className: 'table-split' }, this.gridHost, this.cellPanel.element);
    private readonly chartHost = h('div', { className: 'content', role: 'tabpanel', hidden: true });
    private readonly diffHost = h('div', { className: 'content', role: 'tabpanel', hidden: true });
    private readonly diff: DiffView;
    private readonly grid: Grid;
    private readonly chart: ChartView;

    constructor(root: HTMLElement) {
        root.append(
            h('div', { className: 'toolbar' }, this.title, this.picker, this.meta, this.storage, h('span', { className: 'spacer' }), this.finder.element, this.compareButton, this.flowButton, this.exportButton),
            h('div', { className: 'sqlbar' }, this.editor.element, this.historyButton, h('div', { className: 'run' }, this.runButton, this.status)),
            this.progress.element,
            this.chips,
            this.message,
            this.notice,
            this.tabs,
            this.tableHost,
            this.selectionBar,
            this.chartHost,
            this.diffHost,
        );
        this.diff = new DiffView(this.diffHost, () => this.stopComparing(), text => this.showProblem(text));
        this.chart = new ChartView(this.chartHost, settings => this.setChart(settings), pick => this.pick(pick));
        new SuggestBox(this.editor, {
            tables: () => this.kind === 'file' ? ['this', ...this.attachedTables()] : [],
            columns: () => this.fileColumns,
            files: workspaceFiles,
            describe: ref => this.describe(ref),
            values: (column, start) => this.valuesOf(column, start),
        });
        this.renderTabs();
        this.picker.hidden = true;
        this.grid = new Grid(this.gridHost, {
            headerClick: col => this.cycleSort(col),
            headerMenu: (col, x, y) => this.headerMenu(col, x, y),
            cellMenu: (cell, x, y) => this.cellMenu(cell, x, y),
            copyCell: cell => this.copyCell(cell),
            filterMenu: (col, at) => this.filterMenu(col, at),
            barClick: (col, bar) => this.filterToBar(col, bar),
            copyCells: range => this.copyCells(range),
            selected: range => {
                this.showSelection(range);
                if (this.cellPanel.isOpen) { this.openCell(this.grid.activeCell); }
            },
            openCell: cell => this.openCell(cell),
        });
        this.runButton.addEventListener('click', () => this.running ? this.stop() : this.runTyped());
        this.sqlBox.addEventListener('keydown', e => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); this.runTyped(); }
        });
        this.sqlBox.addEventListener('input', () => this.fitSqlBox());
        this.picker.addEventListener('change', () => {
            const value = this.picker.value;
            post(this.file?.format === 'xlsx' ? { type: 'openTable', sheet: value } : { type: 'openTable', table: value });
        });
        this.exportButton.addEventListener('click', e => this.exportMenu(e.currentTarget as HTMLElement));
        this.historyButton.addEventListener('click', () => this.historyMenu());
        this.flowButton.addEventListener('click', () => post({ type: 'newFlow' }));
        this.compareButton.addEventListener('click', () => {
            this.compareButton.disabled = true;
            this.compareButton.textContent = 'Opening…';
            post({ type: 'compare' });
        });
        onHostMessage(m => this.receive(m));
        post({ type: 'ready' });
    }

    private receive(m: HostMessage) {
        switch (m.type) {
            case 'init': {
                this.kind = m.kind;
                this.flowButton.hidden = m.kind !== 'file';
                this.compareButton.hidden = m.kind !== 'file';
                this.title.textContent = m.title;
                this.history = m.history ?? [];
                this.historyButton.hidden = !this.history.length;
                this.key = m.file?.path ?? m.title;
                this.setFile(m.file);
                const saved = loadState<Saved>();
                if (saved && saved.key === this.key && m.kind === 'file') {
                    this.base = saved.base;
                    this.refine = saved.refine;
                    this.view = saved.view ?? 'table';
                    this.chartSettings = saved.chart ?? { type: 'auto' };
                    this.renderTabs();
                } else {
                    this.base = m.sql;
                    this.refine = noRefinements();
                }
                if (m.problem) {
                    this.showProblem(m.problem);
                    this.sqlBox.value = compose(this.base, this.refine);
                    this.fitSqlBox();
                } else {
                    void this.run();
                }
                break;
            }
            case 'opened': {
                const tableChanged = m.file?.table !== this.file?.table || m.file?.sheet !== this.file?.sheet;
                this.setFile(m.file);
                if (m.problem) {
                    this.showProblem(m.problem);
                } else if (tableChanged) {
                    this.base = DEFAULT_SQL;
                    this.refine = noRefinements();
                    void this.run();
                }
                break;
            }
            case 'reset':
                void this.run();
                if (this.diff.active && this.file?.source) { void this.refreshComparison(this.file.source); }
                break;
            case 'compareWith':
                this.resetCompareButton();
                if (this.file?.source) { void this.startComparing(m.label, m.source, m.columns, this.file.source); }
                break;
            case 'compareFailed':
                this.resetCompareButton();
                this.showProblem(m.message);
                break;
            case 'run':
                this.base = m.sql;
                this.refine = noRefinements();
                void this.run();
                break;
        }
    }

    private setFile(file: OpenedFile | undefined) {
        this.file = file;
        const options = file?.format === 'xlsx' ? file.sheets : file?.tables;
        const current = file?.format === 'xlsx' ? file.sheet : file?.table;
        this.picker.hidden = !options || options.length < 2;
        this.picker.setAttribute('aria-label', file?.format === 'xlsx' ? 'Sheet' : 'Table');
        this.described.clear();
        // `this` belongs to the main connection
        void engine('main', 'describe', { sql: 'SELECT * FROM this' }).then(r => { if (r.ok) { this.fileColumns = r.result.columns as Column[]; } });
        this.picker.replaceChildren(...(options ?? []).map(o => h('option', { value: o, text: o })));
        if (current) { this.picker.value = current; }
        const storage = file?.storage;
        this.storage.hidden = !storage;
        this.storage.textContent = storage ? `DuckDB ${isNewStorage(storage) ? '2.0' : '1.x'} format` : '';
        this.storage.title = storage && isNewStorage(storage) ? 'DuckDB 1.x can\'t open this file. Export can save a copy that it can.' : `DuckDB ${storage} and later can open this file.`;
        this.renderNotice();
    }

    private renderNotice(rejects?: Rejects) {
        const notes: (string | HTMLElement)[] = [...this.file?.notes ?? []];
        if (rejects?.total) {
            const { total, lines } = rejects;
            const list = h('pre', { text: lines.map(l => `${formatCount(l.line)}: ${l.text ?? ''}`).join('\n') + (total > lines.length ? `\n… and ${formatCount(total - lines.length)} more` : '') });
            notes.push(h('details', {}, h('summary', { text: `${formatCount(total)} line${total === 1 ? ' doesn\'t' : 's don\'t'} fit the table and ${total === 1 ? 'is' : 'are'} left out.` }), list));
        }
        const close = h('button', { className: 'link', title: 'Hide this note', 'aria-label': 'Hide this note', text: '×' });
        close.addEventListener('click', () => { this.notice.hidden = true; });
        this.notice.replaceChildren(h('div', {}, ...notes.map(n => typeof n === 'string' ? h('div', { text: n }) : n)), close);
        this.notice.hidden = !notes.length;
    }

    private async loadRejects() {
        const reply = await engine('main', 'rejects', { limit: 50 });
        if (reply.ok) { this.renderNotice(reply.result as unknown as Rejects); }
    }

    /** Tables of an open database, as the query names them */
    private attachedTables(): string[] {
        const { alias, tables } = this.file ?? {};
        return alias && tables ? tables.map(t => [alias, ...tablePath(t)].map(ident).join('.')) : [];
    }

    private describe(ref: string): Promise<Column[]> {
        let columns = this.described.get(ref);
        if (!columns) {
            columns = engine('describe', 'describe', { sql: `SELECT * FROM ${ref}` }).then(r => r.ok ? r.result.columns as Column[] : []);
            this.described.set(ref, columns);
        }
        return columns;
    }

    /** Values of a text column in the current result, the most frequent first */
    private async valuesOf(name: string, start: string): Promise<string[]> {
        const result = this.shown?.result;
        const column = result?.columns.find(c => c.name.toLowerCase() === name.toLowerCase());
        if (!result?.name || result.direct || !column || kindOf(column.type) !== 'text') { return []; }
        const c = `${ident(column.name)}::VARCHAR`;
        const reply = await engine('describe', 'rows', { sql: `SELECT ${c} FROM ${resultTable(result.name)} WHERE starts_with(lower(${c}), ${literal(start.toLowerCase())}) AND length(${c}) < 200 GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 20` });
        return reply.ok ? decode(reply.body).columns[0].map(String) : [];
    }

    private showProblem(text: string) {
        this.message.hidden = false;
        this.message.className = 'message error';
        this.message.replaceChildren(h('pre', { text }));
    }

    /** What went wrong with a query, where, and names that would fix it */
    private showQueryError(sql: string, error: EngineError) {
        if (error.kind !== 'sql') { this.showProblem(error.message); return; }
        const { title, fixes } = explain(error.message, this.fileColumns.map(c => c.name));
        const at = error.position;
        this.editor.mark(at);
        const buttons = !at ? [] : fixes.map(name => {
            const button = h('button', { className: 'primary', text: `Use ${name}` });
            button.addEventListener('click', () => {
                this.sqlBox.value = `${sql.slice(0, at.start)}${applyFix(sql.slice(at.start, at.start + at.length), error.message, name)}${sql.slice(at.start + at.length)}`;
                this.runTyped();
            });
            return button;
        });
        if (isOldSqlError(error.message)) {
            const update = h('button', { className: 'primary', text: 'Update for DuckDB 2.0' });
            update.addEventListener('click', () => {
                // Results of a .sql file: the file is what needs updating
                if (this.kind === 'sql') { post({ type: 'updateSql' }); return; }
                this.sqlBox.value = updateSql(sql).sql;
                this.runTyped();
            });
            buttons.push(update);
        }
        this.message.hidden = false;
        this.message.className = 'message error';
        this.message.replaceChildren(
            h('div', { className: 'explained' }, h('span', { text: title }), ...buttons),
            h('details', {}, h('summary', { text: 'Details' }), h('pre', { text: error.message })));
    }


    private hideMessage() {
        this.message.hidden = true;
        this.message.replaceChildren();
        this.editor.mark(undefined);
    }

    private fitSqlBox() {
        const box = this.sqlBox;
        box.rows = Math.min(MAX_SQL_ROWS, Math.max(1, box.value.split('\n').length));
        // Long lines wrap
        while (box.rows < MAX_SQL_ROWS && box.scrollHeight > box.clientHeight) { box.rows++; }
        this.editor.refresh();
    }

    private save() {
        saveState({ key: this.key, base: this.base, refine: this.refine, view: this.view === 'changes' ? 'table' : this.view, chart: this.chartSettings } satisfies Saved);
    }

    /** Runs whatever is in the SQL box; it becomes the new base query */
    private runTyped() {
        const typed = this.sqlBox.value;
        if (!typed.trim()) { return; }
        if (typed !== compose(this.base, this.refine)) {
            this.base = typed;
            this.refine = noRefinements();
        }
        void this.run();
    }

    private stop() {
        cancel('main', 'profile');
    }

    private setRunning(running: boolean, started = 0) {
        this.running = running;
        this.runButton.textContent = running ? 'Cancel' : 'Run';
        this.runButton.title = running ? 'Stop the query' : 'Run the query (Ctrl+Enter)';
        this.runButton.className = running ? 'secondary' : 'primary';
        clearInterval(this.timer);
        this.progress.stop();
        if (running) {
            this.progress.start();
            const tick = () => {
                const percent = this.progress.percent;
                this.status.textContent = `${percent === undefined ? 'Running…' : `${percent}% ·`} ${formatMs(performance.now() - started)}`;
            };
            tick();
            this.timer = window.setInterval(tick, 200);
        }
    }

    private renderChips() {
        const chips: HTMLElement[] = [];
        const chip = (label: string, remove: () => void, title: string) => {
            const button = h('button', { className: 'chip', title, text: `${label} ×` });
            button.addEventListener('click', remove);
            chips.push(button);
        };
        this.refine.filters.forEach((f, i) => chip(describe(f), () => {
            this.refine.filters.splice(i, 1);
            void this.run();
        }, 'Remove this filter'));
        if (this.refine.sort) {
            chip(`Sorted by ${this.refine.sort.column} ${this.refine.sort.descending ? '↓' : '↑'}`, () => {
                this.refine.sort = undefined;
                void this.run();
            }, 'Remove the sort');
        }
        if (this.refine.hidden.length) {
            const n = this.refine.hidden.length;
            chip(`${n} hidden column${n === 1 ? '' : 's'}`, () => {
                this.refine.hidden = [];
                void this.run();
            }, `Show ${this.refine.hidden.join(', ')}`);
        }
        if (chips.length > 1) {
            const clear = h('button', { className: 'link', text: 'Clear all' });
            clear.addEventListener('click', () => { this.refine = noRefinements(); void this.run(); });
            chips.push(clear);
        }
        this.chips.replaceChildren(...chips);
        this.chips.hidden = !chips.length;
    }

    /** The first rows come from a quick LIMIT query while the full result is stored */
    private canPeek(): boolean {
        return this.kind === 'file' && !this.refine.sort && /^select\s+\*\s+from\s+this\b/i.test(trimStatement(this.base));
    }

    async run() {
        const sql = compose(this.base, this.refine);
        const token = ++this.token;
        if (this.running) { cancel('main', 'profile'); }
        this.sqlBox.value = sql;
        this.fitSqlBox();
        this.renderChips();
        this.save();
        this.hideMessage();
        const started = performance.now();
        this.setRunning(true, started);
        let peeked = false;

        if (this.canPeek()) {
            const peek = await engine('main', 'rows', { sql: `SELECT * FROM (\n${trimStatement(sql)}\n) LIMIT ${PAGE_ROWS}`, limit: PAGE_ROWS });
            if (token !== this.token) { return; }
            if (peek.ok) {
                const decoded = decode(peek.body);
                const columns = peek.result.columns as Column[];
                const sameColumns = this.shown?.result.columns.map(c => c.name).join('\n') === columns.map(c => c.name).join('\n');
                this.grid.setData({ columns, types: decoded.types, rows: decoded.rows, first: decoded }, sameColumns);
                this.meta.textContent = `${formatCount(columns.length)} columns · counting rows…`;
                peeked = true;
            }
        }

        const reply = await engine('main', 'query', { sql, name: 'result', pageSize: PAGE_ROWS });
        if (token !== this.token) { return; }
        this.setRunning(false);
        if (!reply.ok) {
            if (reply.error.kind === 'cancelled') {
                this.status.textContent = 'Cancelled';
            } else {
                this.status.textContent = '';
                this.showQueryError(sql, reply.error);
            }
            if (!peeked) { this.grid.clear(); this.shown = undefined; }
            this.meta.textContent = '';
            return;
        }
        const result = reply.result as unknown as QueryResult;
        const decoded = decode(reply.body);
        const sameColumns = peeked || this.shown?.result.columns.map(c => c.name).join('\n') === result.columns.map(c => c.name).join('\n');
        this.shown = { result, types: decoded.types };
        this.grid.setData({
            columns: result.columns,
            types: decoded.types,
            rows: result.direct ? decoded.rows : result.rows,
            first: decoded,
            fetch: result.direct ? undefined : offset => this.fetchPage(offset),
        }, sameColumns);
        this.finder.element.hidden = result.columns.length + this.refine.hidden.length < MANY_COLUMNS;
        if (this.columnToShow) { this.grid.showColumn(this.columnToShow); }
        this.columnToShow = undefined;
        this.grid.setFiltered(new Set(this.refine.filters.map(f => f.column)));
        this.grid.setSort(this.refine.sort ? result.columns.findIndex(c => c.name === this.refine.sort!.column) : undefined, !!this.refine.sort?.descending);
        this.meta.textContent = `${formatCount(result.rows)} row${result.rows === 1 ? '' : 's'} · ${formatCount(result.columns.length)} column${result.columns.length === 1 ? '' : 's'}`;
        this.status.textContent = `${formatMs(result.ms)}${result.truncated ? ` · first ${formatCount(decoded.rows)} rows shown` : ''}`;
        this.exportButton.disabled = result.direct;
        this.remember(sql, result);
        if (this.file?.skipsLines) { void this.loadRejects(); }

        this.profiles = [];
        if (!sameColumns) { this.chartSettings = { type: 'auto' }; }
        if (this.view === 'chart') { this.showChart(); }
        if (!result.direct && result.rows > 0 && result.name) {
            this.grid.setProfiles([]);
            const profiles = await computeProfiles(resultTable(result.name), result.columns, result.rows);
            if (token === this.token && profiles) {
                this.profiles = profiles;
                this.grid.setProfiles(profiles);
            }
        } else {
            this.grid.setProfiles([]);
        }
    }

    private remember(sql: string, result: QueryResult) {
        if (this.kind !== 'file' || sql === DEFAULT_SQL) { return; }
        const entry: HistoryEntry = { sql, rows: result.rows, ms: result.ms, ...(sql === this.base ? {} : { base: this.base }) };
        this.history = withEntry(this.history, entry);
        this.historyButton.hidden = false;
        post({ type: 'ran', entry });
    }

    private historyMenu() {
        const rect = this.historyButton.getBoundingClientRect();
        showMenu(rect.right, rect.bottom + 2, [
            { heading: `Queries on ${this.title.textContent}` },
            ...this.history.map(entry => ({
                label: entry.sql.replace(/\s+/g, ' ').trim(), code: true, title: entry.sql,
                detail: `${formatCount(entry.rows)} row${entry.rows === 1 ? '' : 's'} · ${formatMs(entry.ms)}`,
                run: () => {
                    this.base = entry.sql;
                    this.refine = noRefinements();
                    void this.run();
                },
            })),
        ]);
    }

    private resetCompareButton() {
        this.compareButton.disabled = false;
        this.compareButton.textContent = 'Compare…';
    }

    private async startComparing(label: string, oldSource: string, oldColumns: Column[], newSource: string) {
        const described = await engine('diff', 'describe', { sql: `SELECT * FROM ${newSource}` });
        if (!described.ok) { this.showProblem(described.error.message); return; }
        this.hideMessage();
        this.view = 'changes';
        const start = this.diff.start({ label, oldSource, oldColumns, newSource, newColumns: described.result.columns as Column[] });
        this.renderTabs();
        await start;
    }

    private async refreshComparison(newSource: string) {
        const described = await engine('diff', 'describe', { sql: `SELECT * FROM ${newSource}` });
        if (described.ok) { await this.diff.refresh(newSource, described.result.columns as Column[]); }
    }

    private stopComparing() {
        this.diff.clear();
        this.view = 'table';
        this.renderTabs();
    }

    private renderTabs() {
        const tab = (view: View, label: string) => {
            const button = h('button', { role: 'tab', 'aria-selected': String(this.view === view), className: this.view === view ? 'active' : '', text: label });
            button.addEventListener('click', () => this.setView(view));
            return button;
        };
        this.tabs.replaceChildren(tab('table', 'Table'), tab('chart', 'Chart'), ...(this.diff?.active ? [tab('changes', 'Changes')] : []));
        this.tableHost.hidden = this.view !== 'table';
        this.selectionBar.hidden = this.view !== 'table' || !this.selectionBar.childElementCount;
        this.chartHost.hidden = this.view !== 'chart';
        this.diffHost.hidden = this.view !== 'changes';
    }

    private setView(view: View) {
        if (view === this.view) { return; }
        this.view = view;
        this.renderTabs();
        this.save();
        if (view === 'chart') { this.showChart(); }
    }

    private setChart(settings: ChartSettings) {
        this.chartSettings = settings;
        this.save();
        this.showChart();
    }

    private showChart() {
        const shown = this.shown;
        if (!shown) { return; }
        cancel('chart');
        const table = shown.result.direct || !shown.result.name ? null : resultTable(shown.result.name);
        void this.chart.show(this.chartSettings, shown.result.columns, this.profiles, table, shown.result.rows);
    }

    /** A clicked bar or point: show its rows in the table */
    private pick(pick: Pick) {
        this.refine.filters.push({ column: '', op: 'sql', value: pick.condition, label: pick.label });
        this.view = 'table';
        this.renderTabs();
        void this.run();
    }

    private async fetchPage(offset: number): Promise<Decoded | undefined> {
        const reply = await engine('page', 'page', { name: 'result', offset, limit: PAGE_ROWS });
        return reply.ok ? decode(reply.body) : undefined;
    }

    private columnName(index: number): string | undefined {
        return this.shown?.result.columns[index]?.name;
    }

    private cycleSort(index: number) {
        const column = this.columnName(index);
        if (!column) { return; }
        const current = this.refine.sort?.column === column ? this.refine.sort : undefined;
        this.refine.sort = !current ? { column, descending: false } : !current.descending ? { column, descending: true } : undefined;
        void this.run();
    }

    private addFilter(filter: Filter) {
        this.refine.filters = this.refine.filters.filter(f => !(f.column === filter.column && f.op === filter.op && f.value === filter.value));
        this.refine.filters.push(filter);
        void this.run();
    }

    /** A column's header holds one filter; applying another replaces it */
    private setHeaderFilter(column: string, filter: Filter | undefined) {
        this.refine.filters = this.refine.filters.filter(f => f.column !== column || !isHeaderFilter(f));
        if (filter) { this.refine.filters.push(filter); }
        void this.run();
    }

    /** The result's columns and the hidden ones, in the file's order when it's known */
    private allColumns(): FoundColumn[] {
        const shown = this.shown?.result.columns ?? [];
        const columns: FoundColumn[] = shown.map((c, i) => {
            const profile = this.profiles[i];
            return { ...c, hidden: false, nulls: profile?.total ? profile.nulls * 100 / profile.total : undefined };
        });
        const position = new Map(this.fileColumns.map((c, i) => [c.name, i]));
        const hidden = this.refine.hidden.map(name => ({ name, type: this.fileColumns[position.get(name) ?? -1]?.type ?? '', hidden: true }));
        const all = [...columns, ...hidden];
        return all.every(c => position.has(c.name)) ? all.sort((a, b) => position.get(a.name)! - position.get(b.name)!) : all;
    }

    private setHidden(name: string, hidden: boolean) {
        const others = this.refine.hidden.filter(n => n !== name);
        if (hidden && (this.shown?.result.columns.length ?? 0) < 2) { return; }
        this.refine.hidden = hidden ? [...others, name] : others;
        if (hidden && this.refine.sort?.column === name) { this.refine.sort = undefined; }
        void this.run();
    }

    private showColumn(name: string) {
        this.setView('table');
        if (this.running) { this.columnToShow = name; } else { this.grid.showColumn(name); }
    }

    private filterMenu(index: number, at: DOMRect) {
        const shown = this.shown?.result;
        const column = shown?.columns[index];
        if (!shown || !column) { return; }
        const current = this.refine.filters.find(f => f.column === column.name && isHeaderFilter(f));
        // Without a filter on it, the column's values are those of the stored result; with one,
        // the query runs again without that filter, on the connection that knows `this`
        const stored = !current && !shown.direct && shown.name;
        const others = { ...this.refine, sort: undefined, hidden: [], filters: this.refine.filters.filter(f => f !== current) };
        openFilter({ left: at.left - 8, bottom: at.bottom + 4 }, {
            column, current,
            rows: stored ? resultTable(stored) : `(\n${trimStatement(compose(this.base, others))}\n)`,
            load: async sql => {
                const reply = await engine(stored ? 'filter' : 'main', 'rows', { sql });
                return reply.ok ? decode(reply.body) : undefined;
            },
            apply: filter => this.setHeaderFilter(column.name, filter),
        });
    }

    /** A click on one bar of the small chart in a header keeps the rows in it */
    private filterToBar(index: number, bar: number) {
        const column = this.shown?.result.columns[index];
        const profile = this.profiles[index];
        if (!column || !profile) { return; }
        const base = { column: column.name, type: column.type };
        if (profile.values) {
            this.setHeaderFilter(column.name, { ...base, op: 'in', values: [profile.values[bar]] });
        } else if (profile.range) {
            const [lo, hi] = profile.range, step = (hi - lo) / profile.bars.length;
            const text = (edge: number) => edgeText(lo + edge * step, column.type, step);
            const last = bar === profile.bars.length - 1;
            this.setHeaderFilter(column.name, { ...base, op: 'range', min: bar ? text(bar) : undefined, max: last ? undefined : text(bar + 1), below: !last });
        }
    }

    private headerMenu(index: number, x: number, y: number) {
        const column = this.columnName(index);
        if (!column) { return; }
        const sorted = this.refine.sort?.column === column;
        showMenu(x, y, [
            { label: 'Filter…', run: () => this.filterMenu(index, new DOMRect(x + 8, y - 4, 0, 0)) },
            'separator',
            { label: 'Sort Ascending', run: () => { this.refine.sort = { column, descending: false }; void this.run(); } },
            { label: 'Sort Descending', run: () => { this.refine.sort = { column, descending: true }; void this.run(); } },
            { label: 'Remove Sort', disabled: !sorted, run: () => { this.refine.sort = undefined; void this.run(); } },
            'separator',
            { label: 'Only Rows Where It Is NULL', run: () => this.addFilter({ column, op: 'is null' }) },
            { label: 'Only Rows Where It Is Not NULL', run: () => this.addFilter({ column, op: 'is not null' }) },
            { label: 'Hide Column', disabled: (this.shown?.result.columns.length ?? 0) < 2, run: () => this.setHidden(column, true) },
            'separator',
            { label: 'Copy Column Name', run: () => post({ type: 'copy', text: column, what: 'the column name' }) },
        ]);
    }

    private cellMenu(cell: CellRef, x: number, y: number) {
        const shown = this.shown;
        const column = this.columnName(cell.column);
        if (!shown || !column) { return; }
        const type = shown.types[cell.column];
        const lit = valueLiteral(cell.value, type, shown.result.columns[cell.column].type);
        const label = cell.value === null || cell.value === undefined ? 'NULL' : formatValue(cell.value, type);
        const short = label.length > 40 ? label.slice(0, 39) + '…' : label;
        const isNull = cell.value === null || cell.value === undefined;
        const range = this.grid.range;
        const block = range && (range.top !== range.bottom || range.left !== range.right) ? range : undefined;
        showMenu(x, y, [
            ...(block ? [
                { label: `Copy ${formatCount((block.bottom - block.top + 1) * (block.right - block.left + 1))} Cells`, run: () => this.copyCells(block) },
                { label: 'Copy with Headers', run: () => this.copyCells(block, true) },
                'separator' as const,
            ] : []),
            isNull
                ? { label: 'Only Rows Where It Is NULL', run: () => this.addFilter({ column, op: 'is null' }) }
                : { label: `Only Rows Where ${column} = ${short}`, disabled: !lit, run: () => this.addFilter({ column, op: '=', value: lit, label: short }) },
            isNull
                ? { label: 'Hide Rows Where It Is NULL', run: () => this.addFilter({ column, op: 'is not null' }) }
                : { label: `Hide Rows Where ${column} = ${short}`, disabled: !lit, run: () => this.addFilter({ column, op: '!=', value: lit, label: short }) },
            'separator',
            { label: 'Open Value', run: () => this.openCell(cell) },
            { label: 'Copy Value', run: () => this.copyCell(cell) },
            { label: 'Copy Row', run: () => void this.copyRow(cell.row) },
        ]);
    }

    /** Shows a cell's whole value beside the table; the panel then follows the selected cell */
    private openCell(cell: CellRef | undefined) {
        const shown = this.shown;
        if (cell && shown) { this.cellPanel.show({ row: cell.row, column: shown.result.columns[cell.column], type: shown.types[cell.column], value: cell.value }); }
    }

    private copyCells(range: CellRange, headers = false) {
        const shown = this.shown;
        if (shown) { void copyCells(this.grid, range, shown.result.columns, shown.types, headers); }
    }

    private showSelection(range: CellRange | undefined) {
        clearTimeout(this.selectionTimer);
        const rows = range ? range.bottom - range.top + 1 : 0, columns = range ? range.right - range.left + 1 : 0;
        if (!range || rows * columns < 2) {
            this.selectionBar.replaceChildren();
            this.selectionBar.hidden = true;
            return;
        }
        const button = (text: string, headers: boolean) => {
            const b = h('button', { className: 'link', text });
            b.addEventListener('click', () => this.copyCells(range, headers));
            return b;
        };
        const totals = h('span', { className: 'totals' });
        this.selectionBar.replaceChildren(
            h('span', { text: `${formatCount(rows)} row${rows === 1 ? '' : 's'} × ${formatCount(columns)} column${columns === 1 ? '' : 's'}` }),
            totals, h('span', { className: 'spacer' }), button('Copy', false), button('Copy with Headers', true));
        this.selectionBar.hidden = this.view !== 'table';
        this.selectionTimer = window.setTimeout(() => void this.addTotals(range, totals), SELECTION_MS);
    }

    /** Sums for up to a few of the selected columns, worked out by DuckDB however many rows there are */
    private async addTotals(range: CellRange, host: HTMLElement) {
        const result = this.shown?.result;
        if (!result?.name || result.direct) { return; }
        const measures = result.columns.slice(range.left, range.right + 1).filter(c => kindOf(c.type) === 'number' && !isIdLike(c.name)).slice(0, MAX_TOTALS);
        if (!measures.length) { return; }
        const sums = measures.map(c => `sum(${ident(c.name)})::DOUBLE, avg(${ident(c.name)})::DOUBLE`).join(', ');
        const reply = await engine('filter', 'rows', { sql: `SELECT ${sums} FROM (SELECT * FROM ${resultTable(result.name)} LIMIT ${range.bottom - range.top + 1} OFFSET ${range.top})`, limit: 1 });
        if (!reply.ok || !host.isConnected) { return; }
        const d = decode(reply.body);
        const number = (v: unknown) => v === null ? '–' : Number(v).toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 });
        host.replaceChildren(...measures.map((c, i) => h('span', {}, `${c.name}: sum `, h('strong', { text: number(d.columns[2 * i][0]) }), ', average ', h('strong', { text: number(d.columns[2 * i + 1][0]) }))));
    }

    private copyCell(cell: CellRef) {
        const type = this.shown?.types[cell.column];
        if (!type) { return; }
        post({ type: 'copy', text: cell.value === null || cell.value === undefined ? '' : formatValue(cell.value, type), what: 'the value' });
    }

    private async copyRow(row: number) {
        const shown = this.shown;
        if (!shown) { return; }
        const page = await this.rowsFrom(row - row % PAGE_ROWS, PAGE_ROWS);
        if (!page) { return; }
        const i = row % PAGE_ROWS;
        const text = shown.result.columns.map((c, col) => `${c.name}\t${formatValue(page.columns[col]?.[i], shown.types[col])}`).join('\n');
        post({ type: 'copy', text, what: 'the row' });
    }

    private async rowsFrom(offset: number, count: number): Promise<Decoded | undefined> {
        const shown = this.shown;
        if (!shown) { return undefined; }
        if (shown.result.direct) {
            return undefined;
        }
        const reply = await engine('page', 'page', { name: 'result', offset, limit: count });
        return reply.ok ? decode(reply.body) : undefined;
    }

    private exportMenu(anchor: HTMLElement) {
        const shown = this.shown;
        const rect = anchor.getBoundingClientRect();
        const rows = shown?.result.rows ?? 0;
        const exportAs = (format: 'csv' | 'parquet' | 'json' | 'xlsx' | 'geojson') => post({ type: 'export', format, name: 'result', rows });
        const none = !shown || shown.result.direct;
        showMenu(rect.left, rect.bottom + 2, [
            { label: 'Save as CSV…', disabled: none, run: () => exportAs('csv') },
            { label: 'Save as Parquet…', disabled: none, run: () => exportAs('parquet') },
            { label: 'Save as JSON…', disabled: none, run: () => exportAs('json') },
            { label: 'Save as Excel Workbook…', disabled: none, run: () => exportAs('xlsx') },
            ...(shown?.result.columns.some(c => c.type.startsWith('GEOMETRY')) ? [{ label: 'Save as GeoJSON…', disabled: none, run: () => exportAs('geojson') }] : []),
            ...(this.file?.storage ? [
                'separator' as const,
                isNewStorage(this.file.storage)
                    ? { label: 'Save Database for DuckDB 1.x…', run: () => post({ type: 'convert', to: '1' }) }
                    : { label: 'Save Database in DuckDB 2.0 Format…', run: () => post({ type: 'convert', to: '2' }) },
            ] : []),
            'separator',
            { label: `Copy as Markdown Table${rows > COPY_ROWS ? ` (first ${formatCount(COPY_ROWS)} rows)` : ''}`, disabled: none, run: () => void this.copyMarkdown() },
            { label: 'Copy SQL', run: () => post({ type: 'copy', text: this.sqlBox.value, what: 'the query' }) },
        ]);
    }

    private async copyMarkdown() {
        const shown = this.shown;
        if (!shown) { return; }
        const rows = await this.rowsFrom(0, COPY_ROWS);
        if (!rows) { return; }
        const cell = (text: string) => text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
        const columns = shown.result.columns;
        const lines = [
            `| ${columns.map(c => cell(c.name)).join(' | ')} |`,
            `| ${columns.map(() => '---').join(' | ')} |`,
        ];
        for (let r = 0; r < rows.rows; r++) {
            lines.push(`| ${columns.map((_, c) => cell(formatValue(rows.columns[c][r], shown.types[c]))).join(' | ')} |`);
        }
        post({ type: 'copy', text: lines.join('\n') + '\n', what: `${formatCount(rows.rows)} rows as a Markdown table` });
    }
}

new App(document.getElementById('app')!);
