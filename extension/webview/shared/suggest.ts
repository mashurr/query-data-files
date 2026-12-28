// What could come next in a query: works out where the cursor is, then ranks columns,
// tables, files, values, functions and keywords for that place.

import { Column } from '../../src/shared/protocol';
import { ident } from '../../src/shared/names';
import { KEYWORDS, tokens } from './highlight';

export interface Suggestion {
    label: string;
    /** Text that replaces the word being typed */
    insert: string;
    detail: string;
    /** How far to step back after inserting, e.g. to land between brackets */
    back?: number;
    /** One line about a function */
    help?: string;
}

/** The place the cursor is in. `from` is where the word being typed starts. */
export type Place =
    | { kind: 'none' }
    | { kind: 'file' | 'table'; from: number; word: string }
    /** `follows` something finished, like a column or a bracket, so a new clause or operator is likely */
    | { kind: 'name'; from: number; word: string; follows: boolean }
    | { kind: 'member'; from: number; word: string; owner: string }
    | { kind: 'value'; from: number; word: string; column: string };

export interface Relation {
    /** As written in the query: this, 'data/orders.csv', crm.customers */
    ref: string;
    alias?: string;
}

export interface SqlFunction {
    name: string;
    kind: string;
    help: string;
}

const NAME = String.raw`(?:"(?:[^"]|"")*"|[A-Za-z_]\w*)`;
const unquote = (name: string) => name.startsWith('"') ? name.slice(1, -1).replace(/""/g, '"') : name;

/** The query with strings and comments blanked out, so the rest can be searched as code */
function code(sql: string): string {
    return tokens(sql).map(t => t.kind === 'string' || t.kind === 'comment' ? t.text.replace(/[^\n]/g, '\u0001') : t.text).join('');
}

export function placeAt(sql: string, cursor: number): Place {
    const before = sql.slice(0, cursor);
    const last = tokens(before).at(-1);
    if (last?.kind === 'comment' && !(last.text.startsWith('/*') && last.text.length > 3 && last.text.endsWith('*/'))) { return { kind: 'none' }; }
    if (last?.kind === 'string' && last.text.startsWith('\'') && (last.text.length === 1 || !/^'(?:[^']|'')*'$/.test(last.text))) {
        const from = cursor - last.text.length + 1;
        const lead = before.slice(0, from - 1);
        const word = before.slice(from);
        if (/\b(?:FROM|JOIN)\s*$/i.test(lead) || /\b(?:read_\w+|sqlite_scan)\(\s*\[?\s*$/i.test(lead) || (/,\s*$/.test(lead) && clause(lead) === 'FROM')) { return { kind: 'file', from, word }; }
        const compared = new RegExp(String.raw`(${NAME})\s*(?:=|<>|!=|\b(?:NOT\s+)?I?LIKE|\b(?:NOT\s+)?IN\s*\((?:\s*'(?:[^']|'')*'\s*,)*)\s*$`, 'i').exec(lead);
        return compared ? { kind: 'value', from, word, column: unquote(compared[1]) } : { kind: 'none' };
    }
    const text = code(before);
    // A quoted name that is still open counts as the word being typed
    const open = /"(?:[^"]|"")*$/.exec(text.replace(/"(?:[^"]|"")*"/g, m => '\u0001'.repeat(m.length)));
    const word = open ? open[0] : /[A-Za-z_]\w*$/.exec(text)?.[0] ?? '';
    const from = cursor - word.length;
    const lead = text.slice(0, from);
    if (/[\d.]\w*$/.test(lead) && !lead.endsWith('.')) { return { kind: 'none' }; }
    const owner = new RegExp(String.raw`(${NAME}(?:\.${NAME})*)\.$`).exec(lead);
    if (owner) { return { kind: 'member', from, word, owner: owner[1] }; }
    // A new name is being made up here
    if (/\bAS\s+$/i.test(lead) && !/\bWITH\b[^()]*\bAS\s+$/i.test(lead)) { return { kind: 'none' }; }
    if (/\b(?:FROM|JOIN)\s+$/i.test(lead) || (/,\s*$/.test(lead) && clause(lead) === 'FROM')) { return { kind: 'table', from, word }; }
    return { kind: 'name', from, word, follows: isFinished(lead) };
}

/** Whether the text ends with a whole expression or table, as in `FROM this ` but not `WHERE a = ` */
function isFinished(text: string): boolean {
    const last = /(?:([A-Za-z_]\w*)|[\w"\u0001)\]]|(?:\bSELECT|[,.(])\s*\*)\s+$/i.exec(text);
    return !!last && !(last[1] && KEYWORDS.has(last[1].toUpperCase()) && !/^(?:END|NULL|TRUE|FALSE|ALL|ASC|DESC)$/i.test(last[1]));
}

/** The clause the end of the text is in, ignoring finished brackets */
function clause(text: string): string | undefined {
    let flat = code(text);
    for (let shorter = ''; shorter !== flat;) { shorter = flat; flat = flat.replace(/\([^()]*\)/g, ' '); }
    return [...flat.slice(flat.lastIndexOf('(') + 1).matchAll(/\b(SELECT|FROM|JOIN|ON|WHERE|GROUP|ORDER|HAVING|LIMIT|QUALIFY|USING)\b/gi)].at(-1)?.[1].toUpperCase();
}

/** The statement around the cursor */
function statementAround(sql: string, cursor: number): string {
    const flat = code(sql);
    const start = flat.lastIndexOf(';', cursor - 1) + 1;
    const end = flat.indexOf(';', cursor);
    return sql.slice(start, end < 0 ? undefined : end);
}

/** Tables and files the statement reads, with their aliases */
export function relations(sql: string, cursor: number): Relation[] {
    const statement = statementAround(sql, cursor);
    const table = String.raw`(?:'(?:[^']|'')*'|${NAME}(?:\.${NAME})*)`;
    const item = String.raw`${table}(?:\s+(?:AS\s+)?${NAME})?`;
    const out: Relation[] = [];
    for (const m of statement.matchAll(new RegExp(String.raw`\b(?:FROM|JOIN)\s+(${item}(?:\s*,\s*${item})*)`, 'gi'))) {
        for (const [, ref, alias] of m[1].matchAll(new RegExp(String.raw`(?:^|,)\s*(${table})(?:\s+(?:AS\s+)?(${NAME}))?`, 'gi'))) {
            out.push({ ref, alias: alias && !KEYWORDS.has(alias.toUpperCase()) ? unquote(alias) : undefined });
        }
    }
    return out;
}

/** Names the query itself defines: WITH queries as tables, and AS names that ORDER BY can use */
export function definedNames(sql: string, cursor: number): { tables: string[]; columns: string[] } {
    const text = code(statementAround(sql, cursor));
    const tables = [...text.matchAll(new RegExp(String.raw`(?:\bWITH(?:\s+RECURSIVE)?|,)\s+(${NAME})\s*(?:\([^()]*\))?\s+AS\s*(?:(?:NOT\s+)?MATERIALIZED\s*)?\(`, 'gi'))].map(m => unquote(m[1]));
    const columns = [...text.matchAll(new RegExp(String.raw`\bAS\s+(${NAME})(?![\w"]|\s*\()`, 'gi'))].map(m => unquote(m[1])).filter(n => !KEYWORDS.has(n.toUpperCase()));
    return { tables: [...new Set(tables)], columns: [...new Set(columns)] };
}

const COMMON = ('count sum avg min max round coalesce date_trunc lower upper length substr replace concat split_part strftime strptime regexp_extract ' +
    'regexp_replace regexp_matches median quantile_cont string_agg list first last row_number rank lag lead year month day hour epoch now greatest ' +
    'least nullif ifnull abs floor ceil trim contains starts_with unnest date_diff date_part read_csv read_parquet read_json read_xlsx').split(' ');

export const columnSuggestion = (c: Column): Suggestion => ({ label: c.name, insert: ident(c.name), detail: c.type });
export const functionSuggestion = (f: SqlFunction): Suggestion => ({ label: f.name, insert: `${f.name}()`, back: 1, detail: f.kind, help: f.help });
const keyword = (k: string): Suggestion => ({ label: k, insert: k, detail: 'keyword' });
export const keywordSuggestions: Suggestion[] = [...KEYWORDS, 'PARTITION BY', 'NULLS LAST'].map(keyword);
/** What usually comes after a finished expression or table */
export const clauseSuggestions: Suggestion[] = ['FROM', 'WHERE', 'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'JOIN', 'LEFT JOIN', 'ON', 'USING', 'AND', 'OR', 'AS', 'BETWEEN', 'LIKE', 'ILIKE', 'IN', 'IS NULL', 'IS NOT NULL', 'ASC', 'DESC', 'UNION ALL'].map(keyword);

/**
 * Suggestions whose label starts with the word, group by group, then those that contain it.
 * Groups come most relevant first; within a group, common functions lead and short names come next.
 */
export function rank(word: string, groups: Suggestion[][], limit = 50): Suggestion[] {
    const typed = word.replace(/^"/, '').toLowerCase();
    const common = (s: Suggestion) => { const i = COMMON.indexOf(s.label); return s.help === undefined || i < 0 ? COMMON.length : i; };
    const order = (a: Suggestion, b: Suggestion) => common(a) - common(b) || (a.help === undefined ? 0 : a.label.length - b.label.length);
    const starts = groups.flatMap(g => g.filter(s => s.label.toLowerCase().startsWith(typed)).sort(order));
    // Keywords and functions only match from the start; names people chose also match in the middle
    const inside = typed ? groups.flatMap(g => g.filter(s => s.help === undefined && s.detail !== 'keyword' && s.label.toLowerCase().indexOf(typed) > 0)) : [];
    const seen = new Set<string>();
    const all = [...starts, ...inside].filter(s => { const key = s.insert.toLowerCase(); if (seen.has(key)) { return false; } seen.add(key); return true; });
    // Nothing to offer once the word is complete
    return all.length === 1 && all[0].insert.toLowerCase() === word.toLowerCase() ? [] : all.slice(0, limit);
}
