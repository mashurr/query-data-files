// The filter under a column header: a range on a histogram for numbers and dates, values to
// tick for text. Applying it changes the query, like every other click in the table.

import { Column } from '../../src/shared/protocol';
import { formatCount, h, svg } from '../shared/dom';
import { closeMenu, showPanel } from '../shared/menu';
import { ident } from '../shared/sqltext';
import { Decoded } from '../shared/values';
import { kindOf } from './profile';
import { Filter, TextMatch, textCondition } from './refine';

const BINS = 40;
const PLOT_WIDTH = 260;
const PLOT_HEIGHT = 56;
/** How near a range's edge the pointer grabs it, in pixels */
const GRAB = 6;
const VALUES = 100;
const SEARCH_MS = 200;

export interface FilterRequest {
    column: Column;
    current?: Filter;
    /** SQL for the rows to choose from: the query without this column's own filter */
    rows: string;
    load(sql: string): Promise<Decoded | undefined>;
    apply(filter: Filter | undefined): void;
}

export function openFilter(at: { left: number; bottom: number }, request: FilterRequest) {
    const { column } = request;
    const kind = kindOf(column.type);
    const body = kind === 'number' || kind === 'time' ? rangeForm(request, kind) : valuesForm(request, kind === 'text');
    const clear = h('button', { type: 'button', className: 'secondary', text: 'Clear', disabled: !request.current });
    clear.addEventListener('click', () => { closeMenu(true); request.apply(undefined); });
    const form = h('form', { className: 'filter-panel', role: 'dialog', 'aria-label': `Filter ${column.name}` },
        h('div', { className: 'filter-title' }, h('strong', { text: column.name }), h('span', { className: 'htype', text: column.type })),
        body.element,
        h('div', { className: 'filter-actions' }, clear, h('button', { className: 'primary', text: 'Apply' })));
    form.addEventListener('submit', e => {
        e.preventDefault();
        const filter = body.read();
        if (filter === 'invalid') { return; }
        closeMenu(true);
        request.apply(filter);
    });
    showPanel(at.left, at.bottom, form);
    form.querySelector<HTMLElement>('input:not([type=checkbox])')?.focus();
}

interface Form {
    element: HTMLElement;
    /** The filter as set, undefined for none */
    read(): Filter | undefined | 'invalid';
}

// ---------- Numbers and dates ----------

const DAY = 86_400;

/** Epoch seconds as DuckDB writes a date or timestamp, to the second */
function timeText(seconds: number, dateOnly: boolean): string {
    const text = new Date(Math.round(seconds) * 1000).toISOString();
    return dateOnly ? text.slice(0, 10) : text.slice(0, 19).replace('T', ' ');
}

/** What a position on the histogram reads as, no finer than the picture shows */
export function edgeText(value: number, type: string, span: number): string {
    if (/^DATE$/i.test(type)) { return timeText(value, true); }
    if (kindOf(type) === 'time') { return timeText(value, span > 60 * DAY && value % DAY === 0); }
    if (/INT/i.test(type)) { return String(Math.round(value)); }
    const digits = Math.max(0, Math.min(12, 3 - Math.floor(Math.log10(span || 1))));
    return String(Number(value.toFixed(digits)));
}

/** The number or epoch seconds someone typed, NaN when it's neither */
function parseEdge(text: string, kind: 'number' | 'time'): number {
    const t = text.trim();
    if (kind === 'number') { return t ? Number(t.replace(/[,_\s]/g, '')) : NaN; }
    return /^\d{4}-\d{1,2}-\d{1,2}([ T]\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?)?$/.test(t) ? Date.parse(`${t.replace(' ', 'T')}${t.length > 10 ? 'Z' : 'T00:00Z'}`) / 1000 : NaN;
}

function rangeForm({ column, current, rows, load }: FilterRequest, kind: 'number' | 'time'): Form {
    const input = (label: string, value: string | undefined) => h('input', { type: 'text', 'aria-label': label, value: value ?? '', spellcheck: 'false' });
    const min = input('From', current?.min), max = input('To', current?.max);
    const nulls = h('input', { type: 'checkbox', checked: current?.nulls ?? false });
    const nullCount = h('span', { className: 'count' });
    const nullRow = h('label', { className: 'check', hidden: !current?.nulls }, nulls, 'Include NULLs', nullCount);
    const plot = svg('svg', { class: 'filter-plot', width: PLOT_WIDTH, height: PLOT_HEIGHT, viewBox: `0 0 ${PLOT_WIDTH} ${PLOT_HEIGHT}`, 'aria-hidden': 'true' });
    const ends = h('div', { className: 'filter-ends' });
    let lo = 0, hi = 0;

    const x = (value: number) => hi > lo ? Math.max(0, Math.min(1, (value - lo) / (hi - lo))) * PLOT_WIDTH : 0;
    const edges = (): [number, number] => {
        const a = parseEdge(min.value, kind), b = parseEdge(max.value, kind);
        return [Number.isNaN(a) ? 0 : x(a), Number.isNaN(b) ? PLOT_WIDTH : x(b)];
    };
    const paint = () => {
        const [from, to] = edges();
        plot.querySelectorAll('rect').forEach(bar => {
            const middle = Number(bar.getAttribute('x')) + Number(bar.getAttribute('width')) / 2;
            bar.setAttribute('class', middle >= from && middle <= to ? 'bar' : 'bar other');
        });
        plot.querySelectorAll('line').forEach((line, i) => { for (const a of ['x1', 'x2']) { line.setAttribute(a, String(Math.max(1, Math.min(PLOT_WIDTH - 1, i ? to : from)))); } });
        for (const field of [min, max]) { field.setAttribute('aria-invalid', String(!!field.value.trim() && Number.isNaN(parseEdge(field.value, kind)))); }
    };
    min.addEventListener('input', paint);
    max.addEventListener('input', paint);

    // Drag an edge to move it, or anywhere else to choose a new range
    plot.addEventListener('pointerdown', e => {
        if (!(hi > lo)) { return; }
        e.preventDefault();
        const position = (ev: PointerEvent) => Math.max(0, Math.min(PLOT_WIDTH, ev.clientX - plot.getBoundingClientRect().left));
        const [from, to] = edges(), start = position(e);
        const fixed = Math.abs(start - from) <= GRAB ? to : Math.abs(start - to) <= GRAB ? from : start;
        const text = (px: number) => px <= 0 || px >= PLOT_WIDTH ? '' : edgeText(lo + px / PLOT_WIDTH * (hi - lo), column.type, hi - lo);
        const move = (ev: PointerEvent) => {
            const now = position(ev);
            min.value = text(Math.min(fixed, now));
            max.value = text(Math.max(fixed, now));
            paint();
        };
        plot.setPointerCapture(e.pointerId);
        plot.addEventListener('pointermove', move);
        plot.addEventListener('pointerup', () => plot.removeEventListener('pointermove', move), { once: true });
    });

    const c = ident(column.name), value = kind === 'time' ? `epoch(${c})` : `${c}::DOUBLE`;
    void load(`WITH s AS (SELECT ${value} AS x FROM ${rows}), r AS (SELECT min(x) AS lo, max(x) AS hi FROM s WHERE isfinite(x))
SELECT CASE WHEN hi = lo THEN 0 ELSE least(${BINS - 1}, floor((x - lo) * ${BINS} / (hi - lo))) END::INTEGER AS b, count(*) AS n, any_value(lo), any_value(hi)
FROM s, r WHERE x IS NULL OR isfinite(x) GROUP BY 1`).then(d => {
        if (!d) { return; }
        const counts = new Array<number>(BINS).fill(0);
        for (let i = 0; i < d.rows; i++) {
            const n = Number(d.columns[1][i]);
            if (d.columns[0][i] === null) {
                nullRow.hidden = false;
                nullCount.textContent = formatCount(n);
            } else {
                counts[Number(d.columns[0][i])] = n;
                lo = Number(d.columns[2][i]);
                hi = Number(d.columns[3][i]);
            }
        }
        const top = Math.max(1, ...counts), slot = PLOT_WIDTH / BINS;
        counts.forEach((n, i) => {
            const height = n ? Math.max(2, n / top * PLOT_HEIGHT) : 0;
            plot.append(svg('rect', { x: i * slot + 0.5, y: PLOT_HEIGHT - height, width: slot - 1, height }));
        });
        plot.append(svg('line', { y1: 0, y2: PLOT_HEIGHT }), svg('line', { y1: 0, y2: PLOT_HEIGHT }));
        const shown = [lo, hi].map(v => edgeText(v, column.type, hi - lo));
        ends.replaceChildren(...shown.map(text => h('span', { text })));
        [min.placeholder, max.placeholder] = shown;
        paint();
    });

    return {
        element: h('div', {}, plot, ends, h('div', { className: 'filter-range' }, min, 'to', max), nullRow),
        read() {
            const from = min.value.trim(), to = max.value.trim();
            const a = parseEdge(from, kind), b = parseEdge(to, kind);
            if ((from && Number.isNaN(a)) || (to && Number.isNaN(b))) { return 'invalid'; }
            if (!from && !to) { return undefined; }
            const clean = (text: string, n: number) => !text ? undefined : kind === 'number' ? String(n) : text;
            // Edges typed the wrong way round mean the same range
            const swap = !!from && !!to && a > b;
            return { column: column.name, op: 'range', type: column.type, min: swap ? clean(to, b) : clean(from, a), max: swap ? clean(from, a) : clean(to, b), nulls: nulls.checked };
        },
    };
}

// ---------- Text ----------

const MATCHES: TextMatch[] = ['contains', 'starts with', 'ends with'];

function valuesForm({ column, current, rows, load }: FilterRequest, listed: boolean): Form {
    const match = h('select', { 'aria-label': 'How to match' }, ...MATCHES.map(m => h('option', { value: m, text: m })));
    match.value = current?.match ?? 'contains';
    const search = h('input', { type: 'text', 'aria-label': 'Text', placeholder: listed ? 'Search values' : 'Text', value: current?.op === 'text' ? current.value ?? '' : '', spellcheck: 'false' });
    const chosen = new Set<string | null>(current?.op === 'in' ? [...current.values ?? [], ...(current.nulls ? [null] : [])] : []);
    const list = h('div', { className: 'filter-values', role: 'group', 'aria-label': 'Values' });
    const note = h('div', { className: 'filter-note' });
    let token = 0, timer = 0;

    const describe = (total?: number) => {
        const text = search.value.trim();
        note.textContent = chosen.size ? `${formatCount(chosen.size)} chosen` : text ? `Keeps every value that ${match.value} “${text}”` : total !== undefined && total > VALUES ? `The ${VALUES} most frequent of ${formatCount(total)} values` : '';
    };
    const refresh = async () => {
        const mine = ++token;
        const c = `${ident(column.name)}::VARCHAR`;
        const condition = textCondition(c, match.value as TextMatch, search.value.trim());
        const d = await load(`SELECT ${c} AS v, count(*) AS n, count(*) OVER () AS total FROM ${rows}${condition ? ` WHERE ${condition}` : ''} GROUP BY 1 ORDER BY n DESC, v LIMIT ${VALUES}`);
        if (!d || mine !== token) { return; }
        const values = Array.from({ length: d.rows }, (_, i) => ({ value: d.columns[0][i] as string | null, n: Number(d.columns[1][i]) }));
        // Values ticked before stay in reach whatever the search finds
        const hidden = [...chosen].filter(v => !values.some(x => x.value === v)).map(value => ({ value, n: undefined }));
        const top = Math.max(1, ...values.map(v => v.n));
        const total = d.rows ? Number(d.columns[2][0]) : 0;
        list.replaceChildren(...[...hidden, ...values].map(({ value, n }) => {
            const box = h('input', { type: 'checkbox', checked: chosen.has(value) });
            box.addEventListener('change', () => {
                if (box.checked) { chosen.add(value); } else { chosen.delete(value); }
                describe(total);
            });
            const meter = h('span', { className: 'meter' }, h('i', { style: `width:${(n ?? 0) / top * 100}%` }));
            return h('label', { className: 'check' }, box, h('span', { className: value === null ? 'value null' : 'value', text: value ?? 'NULL', title: value ?? '' }), n === undefined ? null : meter, n === undefined ? null : h('span', { className: 'count', text: formatCount(n) }));
        }), ...(values.length ? [] : [h('div', { className: 'filter-note', text: 'No values match' })]));
        describe(total);
    };
    const changed = () => {
        describe();
        clearTimeout(timer);
        if (listed) { timer = window.setTimeout(() => void refresh(), SEARCH_MS); }
    };
    search.addEventListener('input', changed);
    match.addEventListener('change', changed);
    describe();
    if (listed) { void refresh(); }

    return {
        element: h('div', {}, h('div', { className: 'filter-search' }, match, search), listed ? list : null, note),
        read() {
            const values = [...chosen].filter((v): v is string => v !== null);
            if (chosen.size) { return { column: column.name, op: 'in', type: column.type, values, nulls: chosen.has(null) }; }
            const text = search.value.trim();
            return text ? { column: column.name, op: 'text', type: column.type, match: match.value as TextMatch, value: text } : undefined;
        },
    };
}
