// Colours for SQL, from the theme's own token colours.

import { RESERVED } from '../../src/shared/names';
import { Range } from '../../src/shared/protocol';
import { h } from './dom';

export interface Token {
    text: string;
    kind?: 'keyword' | 'string' | 'number' | 'comment';
}

/** Keywords people use in queries that can also be column names, so they aren't in RESERVED */
export const KEYWORDS: ReadonlySet<string> = new Set([...RESERVED, ...('BETWEEN COPY ESCAPE EXCLUDE EXISTS EXPLAIN EXTRACT FILTER FIRST FOLLOWING IGNORE INSERT INTERVAL LAST ' +
    'MATERIALIZED NEAREST NULLS OVER PARTITION PERCENT PRECEDING RANGE RECURSIVE RENAME REPLACE RESPECT ROWS SAMPLE SET TIES TRY_CAST ' +
    'UNBOUNDED UPDATE DELETE VALUES VIEW WITHIN').split(' ')]);

// In order: comments, strings, dollar-quoted strings, quoted names, numbers, words
const TOKEN = /(--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|('(?:[^']|'')*(?:'|$)|\$\$[\s\S]*?(?:\$\$|$))|("(?:[^"]|"")*(?:"|$))|(\b\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|([A-Za-z_][A-Za-z0-9_]*)/g;

/** Past this length colouring would slow typing down */
const MAX_LENGTH = 50_000;

export function tokens(sql: string): Token[] {
    if (sql.length > MAX_LENGTH) { return [{ text: sql }]; }
    const out: Token[] = [];
    let end = 0;
    for (const m of sql.matchAll(TOKEN)) {
        const kind = m[1] ? 'comment' : m[2] ? 'string' : m[4] ? 'number' : m[5] && KEYWORDS.has(m[5].toUpperCase()) ? 'keyword' : undefined;
        if (!kind) { continue; }
        if (m.index > end) { out.push({ text: sql.slice(end, m.index) }); }
        out.push({ text: m[0], kind });
        end = m.index + m[0].length;
    }
    if (end < sql.length) { out.push({ text: sql.slice(end) }); }
    return out;
}

/** Read-only SQL, e.g. the query behind a chart */
export function sqlBlock(sql: string): HTMLElement {
    return h('pre', {}, ...coloured(sql));
}

/** `problem` is underlined, whatever colours it spans */
export function coloured(sql: string, problem?: Range): (HTMLElement | string)[] {
    const from = problem?.start ?? 0, to = from + (problem?.length ?? 0);
    let at = 0;
    return tokens(sql).flatMap(token => {
        const start = at;
        at += token.text.length;
        // Cut where the underline starts and ends
        const cuts = [start, ...[from, to].filter(c => c > start && c < at), at];
        return cuts.slice(1).map((end, i) => {
            const text = sql.slice(cuts[i], end);
            const classes = [token.kind ? `sql-${token.kind}` : '', cuts[i] >= from && end <= to ? 'sql-problem' : ''].filter(Boolean).join(' ');
            return classes ? h('span', { className: classes, text }) : text;
        });
    });
}
