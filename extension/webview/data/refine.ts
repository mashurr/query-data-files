// Filters, sorting and hidden columns picked in the grid, layered on the query the
// person wrote. The combined SQL is always shown in the SQL bar, so it can be edited.

import { formatCount } from '../shared/dom';
import { ident, literal, trimStatement } from '../shared/sqltext';
import { kindOf } from './profile';

export type TextMatch = 'contains' | 'starts with' | 'ends with';

export interface Filter {
    column: string;
    /** range, in and text come from the column's header, which holds one of them at a time */
    op: '=' | '!=' | 'is null' | 'is not null' | 'sql' | 'range' | 'in' | 'text';
    /** SQL literal for = and !=, the whole condition for sql (from clicking a chart), or the text to find */
    value?: string;
    /** The column's type, for filters from its header */
    type?: string;
    /** Edges of a range as typed; a missing one is open */
    min?: string;
    max?: string;
    /** The upper edge itself is outside the range */
    below?: boolean;
    match?: TextMatch;
    values?: string[];
    /** NULLs pass a header filter too */
    nulls?: boolean;
    /** Value as shown in the grid, for the chip */
    label?: string;
}

export interface Refinements {
    filters: Filter[];
    sort?: { column: string; descending: boolean };
    hidden: string[];
}

export const noRefinements = (): Refinements => ({ filters: [], hidden: [] });

export const isHeaderFilter = (f: Filter) => f.op === 'range' || f.op === 'in' || f.op === 'text';

export function isEmpty(r: Refinements): boolean {
    return !r.filters.length && !r.sort && !r.hidden.length;
}

const SIMPLE = /^select\s+\*\s+from\s+this$/i;

function condition(f: Filter): string {
    const col = ident(f.column);
    switch (f.op) {
        case 'is null': return `${col} IS NULL`;
        case 'is not null': return `${col} IS NOT NULL`;
        case '=': return `${col} = ${f.value}`;
        case '!=': return `${col} IS DISTINCT FROM ${f.value}`;
        case 'sql': return `(${f.value})`;
        case 'range': case 'in': case 'text': return headerCondition(f, col);
    }
}

/** SQL for text that contains, starts with or ends with something, in any case */
export function textCondition(column: string, match: TextMatch, text: string): string {
    if (!text) { return ''; }
    const wild = { 'contains': `%${text}%`, 'starts with': `${text}%`, 'ends with': `%${text}` }[match];
    // ILIKE reads best; its wildcards need a function that has none
    if (!/[%_\\]/.test(text)) { return `${column} ILIKE ${literal(wild)}`; }
    const name = { 'contains': 'contains', 'starts with': 'starts_with', 'ends with': 'ends_with' }[match];
    return `${name}(lower(${column}), ${literal(text.toLowerCase())})`;
}

function headerCondition(f: Filter, col: string): string {
    const type = f.type ?? '';
    const parts: string[] = [];
    if (f.op === 'range') {
        const edge = (text: string, end: boolean) => kindOf(type) === 'number' ? text
            // A day as the end of a range of timestamps includes that day
            : literal(end && !f.below && /^TIMESTAMP/i.test(type) && !/[ T]/.test(text) ? `${text} 23:59:59.999999` : text);
        const { min, max } = f;
        parts.push(min !== undefined && max !== undefined && !f.below ? `${col} BETWEEN ${edge(min, false)} AND ${edge(max, true)}`
            : [min === undefined ? '' : `${col} >= ${edge(min, false)}`, max === undefined ? '' : `${col} ${f.below ? '<' : '<='} ${edge(max, true)}`].filter(Boolean).join(' AND '));
    } else if (f.op === 'in') {
        const values = f.values ?? [];
        if (values.length) { parts.push(values.length === 1 ? `${col} = ${literal(values[0])}` : `${col} IN (${values.map(literal).join(', ')})`); }
    } else {
        parts.push(textCondition(/^VARCHAR$/i.test(type) ? col : `${col}::VARCHAR`, f.match ?? 'contains', f.value ?? ''));
    }
    if (f.nulls) { parts.push(`${col} IS NULL`); }
    return parts.length > 1 ? `(${parts.join(' OR ')})` : parts[0];
}

/** The query that runs: the base query with the grid's refinements applied */
export function compose(base: string, r: Refinements): string {
    if (isEmpty(r)) { return base; }
    const trimmed = trimStatement(base);
    const from = SIMPLE.test(trimmed) ? 'this' : `(\n${trimmed.replace(/^/gm, '    ')}\n)`;
    const lines = [`SELECT *${r.hidden.length ? ` EXCLUDE (${r.hidden.map(ident).join(', ')})` : ''} FROM ${from}`];
    if (r.filters.length) {
        lines.push(`WHERE ${r.filters.map(condition).join('\n  AND ')}`);
    }
    if (r.sort) {
        lines.push(`ORDER BY ${ident(r.sort.column)} ${r.sort.descending ? 'DESC' : 'ASC'} NULLS LAST`);
    }
    return lines.join('\n');
}

export function describe(f: Filter): string {
    switch (f.op) {
        case 'is null': return `${f.column} is NULL`;
        case 'is not null': return `${f.column} is not NULL`;
        case '=': return `${f.column} = ${f.label ?? f.value}`;
        case '!=': return `${f.column} ≠ ${f.label ?? f.value}`;
        case 'sql': return f.label ?? f.value ?? '';
        case 'range': case 'in': case 'text': return `${f.column} ${describeHeader(f)}${f.nulls && f.op === 'range' ? ' or NULL' : ''}`;
    }
}

function describeHeader(f: Filter): string {
    if (f.op === 'range') {
        const shown = (text: string) => kindOf(f.type ?? '') === 'number' ? Number(text).toLocaleString('en-US', { maximumFractionDigits: 10 }) : text;
        return f.min !== undefined && f.max !== undefined ? `${shown(f.min)} to ${shown(f.max)}` : f.min !== undefined ? `≥ ${shown(f.min)}` : `${f.below ? '<' : '≤'} ${shown(f.max!)}`;
    }
    if (f.op === 'text') { return `${f.match} “${f.value}”`; }
    const values = [...f.values ?? [], ...(f.nulls ? ['NULL'] : [])];
    return `is ${values.length > 3 ? `one of ${formatCount(values.length)} values` : values.join(' or ')}`;
}
