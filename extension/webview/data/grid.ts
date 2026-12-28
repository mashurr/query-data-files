// A virtual grid: only the rows and columns on screen exist in the DOM. Rows come
// from the engine a page at a time as you scroll.

import { DataType, Type } from '@uwdata/flechette';
import { Column } from '../../src/shared/protocol';
import { h, svg } from '../shared/dom';
import { closeMenu } from '../shared/menu';
import { NumberFormat, formatNumber, numberFormat } from '../shared/numbers';
import { Decoded, formatValue, isNumericType } from '../shared/values';
import { Profile, renderProfile } from './profile';

const ROW_HEIGHT = 22;
const HEADER_HEIGHT = 38;
const PROFILE_HEIGHT = 36;
const NUMBER_WIDTH = 64;
const MIN_WIDTH = 48;
const MIN_PROFILE_WIDTH = 104;
const MAX_AUTO_WIDTH = 360;
export const PAGE_ROWS = 200;
const OVERSCAN_ROWS = 12;
const OVERSCAN_PX = 300;
const MAX_PAINTED_ROWS = 400;
const PAINT_FALLBACK_MS = 100;
const DRAG_SCROLL_MS = 60;
// Browsers can't scroll an element taller than about 33 million pixels (1.5 million rows).
// Past this height the scrollbar position maps proportionally onto the rows instead.
const MAX_BODY_PX = 8_000_000;

export interface GridData {
    columns: Column[];
    types: DataType[];
    rows: number;
    first: Decoded;
    /** Omitted when every row is already in `first` */
    fetch?: (offset: number) => Promise<Decoded | undefined>;
    /** This many leading columns carry data for `decorate` and aren't shown */
    hidden?: number;
    /** Room for two values per cell, e.g. an old and a new one */
    wide?: boolean;
    /** Styles a row and its cells after they're filled, e.g. to mark changes */
    decorate?: (row: HTMLElement, cells: Map<number, HTMLElement>, value: (column: number) => unknown) => void;
}

export interface CellRef {
    row: number;
    column: number;
    value: unknown;
}

/** A block of cells, edges included */
export interface CellRange {
    top: number;
    bottom: number;
    left: number;
    right: number;
}

export interface GridActions {
    headerClick(column: number): void;
    headerMenu(column: number, x: number, y: number): void;
    cellMenu(cell: CellRef, x: number, y: number): void;
    copyCell(cell: CellRef): void;
    copyCells?(range: CellRange): void;
    /** A double click or Enter on a cell */
    openCell?(cell: CellRef): void;
    /** The selected cells changed; undefined when none are */
    selected?(range: CellRange | undefined): void;
    /** Tables that can be filtered from their headers */
    filterMenu?(column: number, at: DOMRect): void;
    /** A bar of the small chart under a header */
    barClick?(column: number, bar: number): void;
}

type Page = { columns: unknown[][] } | 'loading' | 'failed';

let grids = 0;

export class Grid {
    private data: GridData | undefined;
    private formats: (NumberFormat | undefined)[] = [];
    private widths: number[] = [];
    private offsets: number[] = [];
    private readonly pages = new Map<number, Page>();
    private profiles: (Profile | undefined)[] = [];
    private sort: { column: number; descending: boolean } | undefined;
    private filtered: ReadonlySet<string> = new Set();
    private selected: { row: number; column: number } | undefined;
    /** The other corner when more than one cell is selected */
    private anchor: { row: number; column: number } | undefined;
    private dragging: 'cells' | 'rows' | undefined;
    private dragPoint = { x: 0, y: 0 };
    private frame = 0;
    private fallback = 0;
    private generation = 0;
    private readonly header: HTMLElement;
    private readonly body: HTMLElement;
    private readonly sizer: HTMLElement;
    private showProfiles = true;
    private measuredChar = 0;
    private readonly activeId = `cell-${++grids}`;

    constructor(private readonly scroller: HTMLElement, private readonly actions: GridActions) {
        scroller.classList.add('grid');
        scroller.tabIndex = 0;
        scroller.setAttribute('role', 'grid');
        this.sizer = h('div', { className: 'grid-sizer' });
        this.header = h('div', { className: 'grid-header', role: 'row' });
        this.body = h('div', { className: 'grid-body', role: 'rowgroup' });
        this.sizer.append(this.header, this.body);
        scroller.append(this.sizer);
        scroller.addEventListener('scroll', () => { closeMenu(); this.schedule(); });
        new ResizeObserver(() => this.schedule()).observe(scroller);
        this.body.addEventListener('mousedown', e => this.press(e));
        this.body.addEventListener('contextmenu', e => this.cellContext(e));
        this.body.addEventListener('dblclick', e => {
            const cell = this.cellAt(e.target);
            if (cell) { this.actions.openCell?.(cell); }
        });
        this.header.addEventListener('contextmenu', e => {
            const col = this.headerColumn(e.target);
            if (col === undefined) { return; }
            e.preventDefault();
            this.actions.headerMenu(col, e.clientX, e.clientY);
        });
        this.header.addEventListener('mousedown', e => {
            const bar = (e.target as Element).closest<SVGElement>('[data-bar]')?.dataset.bar;
            const col = this.headerColumn(e.target);
            if (bar === undefined || col === undefined || e.button !== 0) { return; }
            e.preventDefault();
            this.actions.barClick?.(col, Number(bar));
        });
        scroller.addEventListener('keydown', e => this.key(e));
    }

    get rowCount(): number { return this.data?.rows ?? 0; }

    /** The selected block, a single cell included */
    get range(): CellRange | undefined {
        const a = this.selected, b = this.anchor ?? a;
        return a && b ? { top: Math.min(a.row, b.row), bottom: Math.max(a.row, b.row), left: Math.min(a.column, b.column), right: Math.max(a.column, b.column) } : undefined;
    }

    /** The selected cell, or the corner of the block that moves; undefined until its row is loaded */
    get activeCell(): CellRef | undefined {
        return this.selected && this.cell(this.selected.row, this.selected.column);
    }

    /** Values of rows `from` up to `to`, a page at a time; pages not on screen are fetched and not kept */
    async *read(from: number, to: number): AsyncGenerator<{ columns: unknown[][]; from: number; to: number }> {
        const generation = this.generation, fetch = this.data?.fetch;
        for (let index = Math.floor(from / PAGE_ROWS); index * PAGE_ROWS < to; index++) {
            const start = index * PAGE_ROWS;
            const page = this.pages.get(index);
            // Every row of a result without `fetch` is in the first page
            const columns = !fetch ? this.data?.first.columns : typeof page === 'object' ? page.columns : (await fetch(start))?.columns;
            if (!columns || generation !== this.generation) { return; }
            const shift = fetch ? start : 0;
            yield { columns, from: Math.max(from, start) - shift, to: Math.min(to, start + PAGE_ROWS) - shift };
        }
    }

    setData(data: GridData, keepLayout = false) {
        const sameColumns = keepLayout && this.data
            && this.data.columns.length === data.columns.length
            && this.data.columns.every((c, i) => c.name === data.columns[i].name);
        this.data = data;
        this.formats = data.columns.map((c, i) => numberFormat(c.name, data.types[i], (data.first.columns[i] ?? []) as unknown[]));
        this.generation++;
        this.pages.clear();
        this.pages.set(0, { columns: data.first.columns });
        if (!sameColumns) {
            this.widths = data.columns.map((c, i) => i < (data.hidden ?? 0) ? 0
                : Math.min(MAX_AUTO_WIDTH, this.autoWidth(c, i, data.first.columns[i] ?? []) * (data.wide ? 1.8 : 1)));
            this.profiles = [];
            this.select(undefined);
            this.scroller.scrollTop = 0;
            this.scroller.scrollLeft = 0;
        }
        // Another result: the same place may hold other values, or none
        if (this.selected) { this.select(this.selected.row < data.rows ? this.selected : undefined); }
        this.layout();
    }

    clear() {
        this.data = undefined;
        this.generation++;
        this.pages.clear();
        this.select(undefined);
        this.layout();
    }

    setSort(column: number | undefined, descending: boolean) {
        this.sort = column === undefined ? undefined : { column, descending };
        this.paintHeader();
    }

    /** Scrolls to a column and selects its topmost cell on screen */
    showColumn(name: string) {
        const column = this.data?.columns.findIndex(c => c.name === name) ?? -1;
        if (column < 0) { return; }
        this.scroller.scrollLeft = this.offsets[column] - NUMBER_WIDTH - (this.scroller.clientWidth - NUMBER_WIDTH - this.widths[column]) / 2;
        this.moveTo(Math.min(this.data!.rows - 1, Math.ceil(this.topRow())), column);
        this.scroller.focus({ preventScroll: true });
    }

    /** Marks the columns that have a filter */
    setFiltered(names: ReadonlySet<string>) {
        this.filtered = names;
        this.paintHeader();
    }

    setProfiles(profiles: (Profile | undefined)[]) {
        this.profiles = profiles;
        this.paintHeader();
    }

    setProfilesVisible(visible: boolean) {
        this.showProfiles = visible;
        this.layout();
    }

    /** Width of one character in the editor font the cells use */
    private charWidth(): number {
        if (!this.measuredChar) {
            const probe = h('div', { className: 'cell', style: 'position:absolute;visibility:hidden;width:auto' }, '0'.repeat(20));
            this.body.append(probe);
            this.measuredChar = probe.getBoundingClientRect().width / 20 || 8;
            probe.remove();
        }
        return this.measuredChar;
    }

    /** A value as its cell shows it */
    display(value: unknown, column: number): string {
        const type = this.data!.types[column], format = this.formats[column];
        return format && value !== null && value !== undefined ? formatNumber(value, type, format) : formatValue(value, type);
    }

    private autoWidth(column: Column, index: number, sample: unknown[]): number {
        const char = this.charWidth();
        let text = column.name.length * 1.1 + 2;
        for (let i = 0; i < Math.min(sample.length, 50); i++) {
            text = Math.max(text, this.display(sample[i], index).length);
        }
        const floor = this.showProfiles ? MIN_PROFILE_WIDTH : MIN_WIDTH + 30;
        return Math.round(Math.min(MAX_AUTO_WIDTH, Math.max(floor, text * char + 16)));
    }

    private headerHeight(): number {
        return HEADER_HEIGHT + (this.showProfiles ? PROFILE_HEIGHT : 0);
    }

    private layout() {
        this.offsets = [];
        let x = NUMBER_WIDTH;
        for (const w of this.widths) { this.offsets.push(x); x += w; }
        const rows = this.data?.rows ?? 0;
        this.scroller.setAttribute('aria-rowcount', String(rows + 1));
        this.scroller.setAttribute('aria-colcount', String(this.widths.filter(Boolean).length));
        this.sizer.style.width = `${x}px`;
        this.sizer.style.height = `${this.headerHeight() + this.bodyHeight()}px`;
        this.header.style.height = `${this.headerHeight()}px`;
        this.body.style.top = `${this.headerHeight()}px`;
        this.body.style.height = `${this.bodyHeight()}px`;
        this.schedule();
    }

    private bodyHeight(): number {
        return Math.min((this.data?.rows ?? 0) * ROW_HEIGHT, MAX_BODY_PX);
    }

    private scaled(): boolean {
        return (this.data?.rows ?? 0) * ROW_HEIGHT > MAX_BODY_PX;
    }

    /** Rows that fit on screen, and how far the body can scroll */
    private viewport() {
        const visible = Math.max(1, Math.floor((this.scroller.clientHeight - this.headerHeight()) / ROW_HEIGHT));
        const maxScroll = Math.max(1, this.bodyHeight() - (this.scroller.clientHeight - this.headerHeight()));
        return { visible, maxScroll };
    }

    /** The (fractional) row at the top of the screen */
    private topRow(): number {
        const top = Math.max(0, this.scroller.scrollTop);
        if (!this.scaled()) { return top / ROW_HEIGHT; }
        const { visible, maxScroll } = this.viewport();
        return Math.min(1, top / maxScroll) * Math.max(0, (this.data?.rows ?? 0) - visible);
    }

    private rowY(row: number): number {
        return this.scaled() ? Math.max(0, this.scroller.scrollTop) + (row - this.topRow()) * ROW_HEIGHT : row * ROW_HEIGHT;
    }

    private scrollToRow(row: number) {
        if (!this.scaled()) { this.scroller.scrollTop = row * ROW_HEIGHT; return; }
        const { visible, maxScroll } = this.viewport();
        this.scroller.scrollTop = row / Math.max(1, (this.data?.rows ?? 0) - visible) * maxScroll;
    }

    /** Paints on the next frame, or after a moment if frames are paused (a window the browser thinks is hidden) */
    private schedule() {
        if (this.frame) { return; }
        const run = () => {
            if (!this.frame) { return; }
            cancelAnimationFrame(this.frame);
            clearTimeout(this.fallback);
            this.frame = 0;
            this.paint();
        };
        this.frame = requestAnimationFrame(run);
        this.fallback = window.setTimeout(run, PAINT_FALLBACK_MS);
    }

    private visibleColumns(): number[] {
        const left = this.scroller.scrollLeft - OVERSCAN_PX;
        const right = this.scroller.scrollLeft + this.scroller.clientWidth + OVERSCAN_PX;
        const out: number[] = [];
        for (let i = 0; i < this.widths.length; i++) {
            if (this.widths[i] && this.offsets[i] + this.widths[i] >= left && this.offsets[i] <= right) { out.push(i); }
        }
        return out;
    }

    private paint() {
        this.paintHeader();
        this.paintBody();
    }

    private paintHeader() {
        const data = this.data;
        if (!data) { this.header.replaceChildren(); return; }
        const cells: HTMLElement[] = [h('div', { className: 'hcell number', style: `width:${NUMBER_WIDTH}px` }, '#')];
        for (const i of this.visibleColumns()) {
            const col = data.columns[i];
            const sorted = this.sort?.column === i ? (this.sort.descending ? ' ↓' : ' ↑') : '';
            const title = h('button', { className: 'hname', title: `${col.name} (${col.type}). Click to sort, right-click for more.` },
                h('span', { className: 'name', text: col.name }),
                h('span', { className: 'sort', text: sorted }));
            // Mouse sorting fires on press: the header can redraw (profiles arriving) before the release,
            // which would swallow a click. Enter and Space still work through click.
            title.addEventListener('mousedown', e => { if (e.button === 0) { e.preventDefault(); this.actions.headerClick(i); } });
            title.addEventListener('click', e => { if (e.detail === 0) { this.actions.headerClick(i); } });
            const cell = h('div', {
                className: `hcell${isNumericType(data.types[i]) ? ' numeric' : ''}`,
                role: 'columnheader', 'data-col': i,
                style: `left:${this.offsets[i]}px;width:${this.widths[i]}px`,
            }, title, h('span', { className: 'htype', text: col.type }));
            if (this.actions.filterMenu) { cell.append(this.filterButton(col.name, i)); }
            if (this.showProfiles) { cell.append(renderProfile(this.profiles[i], this.widths[i], !!this.actions.barClick)); }
            const grip = h('span', { className: 'resize', title: 'Drag to resize' });
            grip.addEventListener('mousedown', e => this.startResize(e, i));
            grip.addEventListener('dblclick', () => this.fitColumn(i));
            cell.append(grip);
            cells.push(cell);
        }
        this.header.replaceChildren(...cells);
    }

    private filterButton(name: string, column: number): HTMLElement {
        const on = this.filtered.has(name);
        const icon = svg('svg', { viewBox: '0 0 14 14', width: 12, height: 12, 'aria-hidden': 'true' });
        icon.append(svg('path', { d: 'M1.5 2.5h11L8.4 7.3v4.2l-2.8-1.4V7.3z' }));
        const button = h('button', { className: `hfilter${on ? ' on' : ''}`, title: `Filter ${name}`, 'aria-label': `Filter ${name}`, 'aria-pressed': String(on), tabindex: '-1' });
        button.append(icon);
        // On press, like sorting: the header can redraw before the release
        button.addEventListener('mousedown', e => { if (e.button === 0) { e.preventDefault(); e.stopPropagation(); this.actions.filterMenu!(column, button.getBoundingClientRect()); } });
        button.addEventListener('click', e => { if (e.detail === 0) { this.actions.filterMenu!(column, button.getBoundingClientRect()); } });
        return button;
    }

    private paintBody() {
        const data = this.data;
        if (!data) { this.body.replaceChildren(); return; }
        const topRow = this.topRow();
        const first = Math.max(0, Math.floor(topRow) - OVERSCAN_ROWS);
        // Capped in case the grid's box isn't sized yet and reports its full content height
        const last = Math.min(data.rows, Math.ceil(topRow + this.scroller.clientHeight / ROW_HEIGHT) + OVERSCAN_ROWS, first + MAX_PAINTED_ROWS);
        const columns = this.visibleColumns();
        const range = this.anchor ? this.range : undefined;
        const rows: HTMLElement[] = [];
        for (let r = first; r < last; r++) {
            const page = this.page(r);
            const row = h('div', { className: 'row', role: 'row', 'data-row': r, 'aria-rowindex': r + 2, style: `top:${this.rowY(r)}px` },
                h('div', { className: 'cell number', text: (r + 1).toLocaleString('en-US') }));
            const cells = new Map<number, HTMLElement>();
            for (const c of columns) {
                const cell = h('div', {
                    className: 'cell', role: 'gridcell', 'data-col': c,
                    style: `left:${this.offsets[c]}px;width:${this.widths[c]}px`,
                });
                if (typeof page === 'object') {
                    const value = page.columns[c]?.[r % PAGE_ROWS];
                    this.fillCell(cell, value, c);
                } else {
                    cell.classList.add('pending');
                    if (page === 'failed') { cell.textContent = '—'; }
                }
                if (range && r >= range.top && r <= range.bottom && c >= range.left && c <= range.right) {
                    cell.classList.add('in-range', ...[r === range.top && 'top', r === range.bottom && 'bottom', c === range.left && 'left', c === range.right && 'right'].filter((e): e is string => !!e));
                    cell.setAttribute('aria-selected', 'true');
                }
                if (this.selected?.row === r && this.selected.column === c) {
                    cell.classList.add('selected');
                    cell.id = this.activeId;
                }
                row.append(cell);
                cells.set(c, cell);
            }
            if (data.decorate && typeof page === 'object') {
                data.decorate(row, cells, column => page.columns[column]?.[r % PAGE_ROWS]);
            }
            rows.push(row);
        }
        this.body.replaceChildren(...rows);
        // Screen readers follow the selected cell while the grid keeps the focus
        if (this.body.querySelector('.cell.selected')) { this.scroller.setAttribute('aria-activedescendant', this.activeId); } else { this.scroller.removeAttribute('aria-activedescendant'); }
    }

    private fillCell(cell: HTMLElement, value: unknown, column: number) {
        const type = this.data!.types[column];
        if (value === null || value === undefined) {
            cell.classList.add('null');
            cell.textContent = 'NULL';
            return;
        }
        const text = this.display(value, column);
        cell.textContent = text.length > 2000 ? text.slice(0, 2000) + '…' : text;
        if (isNumericType(type)) { cell.classList.add('numeric'); }
        if (type.typeId === Type.Bool) { cell.classList.add('bool'); }
        const exact = this.formats[column] ? formatValue(value, type) : text;
        // The whole value on hover when it is cut off or rounded
        if (text.length * this.charWidth() > (parseFloat(cell.style.width) || 0) - 12 || (type.typeId === Type.Float && Number(text.replace(/,/g, '')) !== Number(exact))) { cell.title = exact.slice(0, 4000); }
    }

    /** The page a row is on, starting a fetch when it isn't loaded yet */
    private page(row: number): Page | undefined {
        const index = Math.floor(row / PAGE_ROWS);
        const page = this.pages.get(index);
        if (page) { return page; }
        const fetch = this.data?.fetch;
        if (!fetch) { return 'failed'; }
        this.pages.set(index, 'loading');
        const generation = this.generation;
        fetch(index * PAGE_ROWS).then(decoded => {
            if (generation !== this.generation) { return; }
            this.pages.set(index, decoded ? { columns: decoded.columns } : 'failed');
            this.schedule();
            if (this.selected && Math.floor(this.selected.row / PAGE_ROWS) === index) { this.actions.selected?.(this.range); }
        });
        return 'loading';
    }

    private cellAt(target: EventTarget | null): CellRef | undefined {
        const cell = (target as HTMLElement | null)?.closest?.('.cell[data-col]') as HTMLElement | null;
        const row = cell?.parentElement as HTMLElement | null;
        if (!cell || !row) { return undefined; }
        const r = Number(row.dataset.row), c = Number(cell.dataset.col);
        const page = this.pages.get(Math.floor(r / PAGE_ROWS));
        if (typeof page !== 'object') { return undefined; }
        return { row: r, column: c, value: page.columns[c]?.[r % PAGE_ROWS] };
    }

    private headerColumn(target: EventTarget | null): number | undefined {
        const cell = (target as HTMLElement | null)?.closest?.('.hcell[data-col]') as HTMLElement | null;
        return cell ? Number(cell.dataset.col) : undefined;
    }

    /** Starts selecting: a cell, or a whole row from its number; Shift extends what's selected */
    private press(e: MouseEvent) {
        if (e.button !== 0 || !this.data) { return; }
        const row = this.rowAt(e.target), cell = this.cellAt(e.target);
        const first = this.data.hidden ?? 0, last = this.data.columns.length - 1;
        if (row === undefined || !(cell || (e.target as HTMLElement).classList.contains('number'))) { return; }
        e.preventDefault();
        this.scroller.focus({ preventScroll: true });
        this.dragging = cell ? 'cells' : 'rows';
        const anchor = e.shiftKey ? this.anchor ?? this.selected : undefined;
        if (cell) { this.select({ row, column: cell.column }, anchor); }
        else { this.select({ row, column: last }, { row: anchor?.row ?? row, column: first }); }

        const from = this.anchor ?? this.selected!;
        const follow = () => {
            // Past an edge, the table scrolls towards the pointer
            const box = this.scroller.getBoundingClientRect(), { x, y } = this.dragPoint;
            const top = box.top + this.headerHeight(), left = box.left + NUMBER_WIDTH;
            const pull = (at: number, low: number, high: number) => at < low ? at - low : at > high ? at - high : 0;
            this.scroller.scrollTop += 2 * pull(y, top, box.top + this.scroller.clientHeight);
            if (this.dragging === 'cells') { this.scroller.scrollLeft += 2 * pull(x, left, box.left + this.scroller.clientWidth); }
            const inside = (at: number, low: number, high: number) => Math.max(low + 1, Math.min(high - 2, at));
            const under = document.elementFromPoint(inside(x, this.dragging === 'rows' ? box.left : left, box.left + this.scroller.clientWidth), inside(y, top, box.top + this.scroller.clientHeight));
            const toRow = this.rowAt(under), toCell = this.cellAt(under);
            if (toRow === undefined) { return; }
            if (this.dragging === 'rows') { this.select({ row: toRow, column: last }, { row: from.row, column: first }); }
            else if (toCell && (toRow !== this.selected?.row || toCell.column !== this.selected.column)) { this.select({ row: toRow, column: toCell.column }, from); }
        };
        const move = (ev: MouseEvent) => {
            // The button may have been released outside the window
            if (!(ev.buttons & 1)) { up(); return; }
            this.dragPoint = { x: ev.clientX, y: ev.clientY };
            follow();
        };
        this.dragPoint = { x: e.clientX, y: e.clientY };
        const timer = window.setInterval(() => { if (this.dragPoint.x !== e.clientX || this.dragPoint.y !== e.clientY) { follow(); } }, DRAG_SCROLL_MS);
        const up = () => {
            this.dragging = undefined;
            clearInterval(timer);
            window.removeEventListener('mousemove', move);
            window.removeEventListener('mouseup', up);
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
    }

    private rowAt(target: EventTarget | null): number | undefined {
        const row = (target as HTMLElement | null)?.closest?.('.row') as HTMLElement | null;
        return row && this.body.contains(row) ? Number(row.dataset.row) : undefined;
    }

    private cellContext(e: MouseEvent) {
        const cell = this.cellAt(e.target);
        if (!cell) { return; }
        e.preventDefault();
        const r = this.anchor && this.range;
        // A click inside the selected block is about the block
        if (!r || cell.row < r.top || cell.row > r.bottom || cell.column < r.left || cell.column > r.right) { this.select({ row: cell.row, column: cell.column }); }
        this.scroller.focus({ preventScroll: true });
        this.actions.cellMenu(cell, e.clientX, e.clientY);
    }

    private key(e: KeyboardEvent) {
        const data = this.data;
        // Keys in the header's buttons are theirs
        if (!data || !data.rows || e.target !== this.scroller || e.altKey && e.key !== 'ArrowDown') { return; }
        const jump = e.ctrlKey || e.metaKey;
        const last = { row: data.rows - 1, column: data.columns.length - 1 }, first = { row: 0, column: data.hidden ?? 0 };
        if (!this.selected) {
            if (!/^(Arrow|Home|End|Page)/.test(e.key)) { return; }
            // The first key press picks a cell on screen; the ones after it move
            e.preventDefault();
            this.moveTo(Math.min(last.row, Math.ceil(this.topRow())), this.visibleColumns().find(c => this.offsets[c] >= this.scroller.scrollLeft + NUMBER_WIDTH) ?? first.column);
            return;
        }
        let { row, column } = this.selected;
        const page = Math.max(1, this.viewport().visible - 1);
        switch (e.key) {
            case 'ArrowDown':
                if (e.altKey) { this.keyFilter(column); e.preventDefault(); return; }
                row = jump ? last.row : row + 1;
                break;
            case 'ArrowUp': row = jump ? first.row : row - 1; break;
            case 'ArrowRight': column = jump ? last.column : column + 1; break;
            case 'ArrowLeft': column = jump ? first.column : column - 1; break;
            case 'PageDown': row += page; break;
            case 'PageUp': row -= page; break;
            case 'Home': column = first.column; if (jump) { row = first.row; } break;
            case 'End': column = last.column; if (jump) { row = last.row; } break;
            case 'Escape': this.select(undefined); return;
            case 'Enter': {
                const cell = this.activeCell;
                if (cell) { this.actions.openCell?.(cell); }
                e.preventDefault();
                return;
            }
            case 'ContextMenu': this.keyMenu(); e.preventDefault(); return;
            case 'F10':
                if (e.shiftKey) { this.keyMenu(); e.preventDefault(); }
                return;
            case 'a':
                if (jump) {
                    this.select(last, first);
                    e.preventDefault();
                }
                return;
            case 'c':
                if (jump) {
                    const cell = this.cell(row, column);
                    if (this.anchor && this.actions.copyCells) { this.actions.copyCells(this.range!); } else if (cell) { this.actions.copyCell(cell); }
                    e.preventDefault();
                }
                return;
            default: return;
        }
        e.preventDefault();
        this.moveTo(Math.max(first.row, Math.min(last.row, row)), Math.max(first.column, Math.min(last.column, column)), e.shiftKey);
    }

    private moveTo(row: number, column: number, extend = false) {
        this.select({ row, column }, extend ? this.anchor ?? this.selected : undefined);
        this.reveal(row, column);
    }

    private select(cell: { row: number; column: number } | undefined, anchor?: { row: number; column: number }) {
        this.selected = cell;
        this.anchor = anchor && cell && (anchor.row !== cell.row || anchor.column !== cell.column) ? anchor : undefined;
        this.actions.selected?.(this.range);
        this.schedule();
    }

    private cell(row: number, column: number): CellRef | undefined {
        const page = this.pages.get(Math.floor(row / PAGE_ROWS));
        return typeof page === 'object' ? { row, column, value: page.columns[column]?.[row % PAGE_ROWS] } : undefined;
    }

    /** The menu of the selected cell, for the keyboard's menu key */
    private keyMenu() {
        const box = this.body.querySelector('.cell.selected')?.getBoundingClientRect();
        const cell = this.selected && this.cell(this.selected.row, this.selected.column);
        if (box && cell) { this.actions.cellMenu(cell, box.left + 8, box.bottom); }
    }

    private keyFilter(column: number) {
        const button = this.header.querySelector(`.hcell[data-col="${column}"] .hfilter`);
        if (button) { this.actions.filterMenu?.(column, button.getBoundingClientRect()); }
    }

    private reveal(row: number, column: number) {
        const s = this.scroller;
        const { visible } = this.viewport();
        const topRow = this.topRow();
        if (row < topRow) { this.scrollToRow(row); }
        if (row >= topRow + visible) { this.scrollToRow(row - visible + 1); }
        const left = this.offsets[column], right = left + this.widths[column];
        // A column wider than the view shows its start
        if (right > s.scrollLeft + s.clientWidth) { s.scrollLeft = right - s.clientWidth; }
        if (left - NUMBER_WIDTH < s.scrollLeft) { s.scrollLeft = left - NUMBER_WIDTH; }
    }

    private startResize(e: MouseEvent, column: number) {
        e.preventDefault();
        e.stopPropagation();
        const start = e.clientX, width = this.widths[column];
        const move = (ev: MouseEvent) => {
            this.widths[column] = Math.max(MIN_WIDTH, width + ev.clientX - start);
            this.layout();
        };
        const up = () => {
            window.removeEventListener('mousemove', move);
            window.removeEventListener('mouseup', up);
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
    }

    private fitColumn(column: number) {
        const data = this.data;
        if (!data) { return; }
        const loaded: unknown[] = [];
        for (const page of this.pages.values()) {
            if (typeof page === 'object') { loaded.push(...(page.columns[column] ?? []).slice(0, 500)); }
        }
        this.widths[column] = this.autoWidth(data.columns[column], column, loaded);
        this.layout();
    }
}
