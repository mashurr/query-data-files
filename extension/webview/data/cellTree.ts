// A nested value as a tree. Every item knows the SQL that reads it, so a path that is
// copied runs as it is: lists count from 1 and JSON arrays from 0, as they do in DuckDB.

import { DataType, Type } from '@uwdata/flechette';
import { ident, literal } from '../shared/sqltext';
import { formatValue } from '../shared/values';

export interface TreeItem {
    label: string;
    /** SQL for this value */
    sql: string;
    /** What a value without items reads as, and its colour */
    text: string;
    kind: 'object' | 'list' | 'string' | 'number' | 'boolean' | 'null' | 'other';
    /** Number of items; undefined for values that can't have any */
    size?: number;
    items(from: number, to: number): TreeItem[];
}

const NO_ITEMS = () => [];

/** A number JavaScript can't hold exactly, kept as it was written */
class Exact {
    constructor(readonly text: string) {}
}

function parseJson(text: string): unknown {
    return JSON.parse(text, (_key, value, context?: { source?: string }) =>
        typeof value === 'number' && context?.source !== undefined && String(value) !== context.source && Number.isInteger(value) ? new Exact(context.source) : value);
}

/** The tree for a cell, or undefined for a value that isn't nested */
export function cellTree(name: string, value: unknown, type: DataType, duckType: string): TreeItem | undefined {
    const root = fromValue(name, ident(name), value, type, duckType.includes('VARIANT'));
    return root.size === undefined ? undefined : root;
}

function fromValue(label: string, sql: string, value: unknown, type: DataType, variant: boolean): TreeItem {
    if (value === null || value === undefined) { return { label, sql, text: 'NULL', kind: 'null', items: NO_ITEMS }; }
    switch (type.typeId) {
        case Type.Struct: {
            const record = value as Record<string, unknown>;
            return branch(label, sql, 'object', type.children.map(f => () => fromValue(f.name, `${sql}.${ident(f.name)}`, record[f.name], f.type, variant)));
        }
        case Type.List: case Type.LargeList: case Type.FixedSizeList: case Type.ListView: case Type.LargeListView: {
            const list = value as ArrayLike<unknown>, child = type.children[0].type;
            return branch(label, sql, 'list', Array.from({ length: list.length }, (_, i) => () => fromValue(String(i + 1), `${sql}[${i + 1}]`, list[i], child, variant)));
        }
        case Type.Map: {
            const entry = type.children[0].type as DataType & { children: { type: DataType }[] };
            const [keyType, valueType] = [entry.children[0].type, entry.children[1].type];
            const pairs = value instanceof Map ? [...value.entries()] : value as [unknown, unknown][];
            return branch(label, sql, 'object', pairs.map(([k, v]) => () => {
                const key = formatValue(k, keyType);
                return fromValue(key, `${sql}[${keyType.typeId === Type.Int ? key : literal(key)}]`, v, valueType, variant);
            }));
        }
        case Type.Utf8: case Type.LargeUtf8: case Type.Utf8View: {
            const text = String(value);
            if (variant || /^\s*[[{]/.test(text)) {
                try {
                    const json = parseJson(text);
                    return variant ? fromVariant(label, sql, json) : fromJson(label, sql, '$', json);
                } catch { /* text that only looks like JSON */ }
            }
            return { label, sql, text, kind: 'string', items: NO_ITEMS };
        }
        case Type.Dictionary: return fromValue(label, sql, value, type.dictionary, variant);
        default: {
            const kind = type.typeId === Type.Bool ? 'boolean' : type.typeId === Type.Int || type.typeId === Type.Float || type.typeId === Type.Decimal ? 'number' : 'other';
            return { label, sql, text: formatValue(value, type), kind, items: NO_ITEMS };
        }
    }
}

/** Items are made when they are first shown, so opening a long list is quick */
function branch(label: string, sql: string, kind: 'object' | 'list', make: (() => TreeItem)[]): TreeItem {
    return { label, sql, text: '', kind, size: make.length, items: (from, to) => make.slice(from, to).map(m => m()) };
}

function leaf(label: string, sql: string, value: unknown): TreeItem {
    const kind = value === null ? 'null' : value instanceof Exact || typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string';
    return { label, sql, text: value === null ? 'null' : value instanceof Exact ? value.text : String(value), kind, items: NO_ITEMS };
}

const isBranch = (v: unknown): v is Record<string, unknown> | unknown[] => typeof v === 'object' && v !== null && !(v instanceof Exact);

/** JSON is read with a path in one string: details->>'$.customer.city' */
function fromJson(label: string, column: string, path: string, value: unknown): TreeItem {
    const at = path === '$' ? column : `${column}${isBranch(value) ? '->' : '->>'}${literal(path)}`;
    if (!isBranch(value)) { return leaf(label, at, value); }
    if (Array.isArray(value)) { return branch(label, at, 'list', value.map((v, i) => () => fromJson(String(i), column, `${path}[${i}]`, v))); }
    return branch(label, at, 'object', Object.entries(value).map(([k, v]) => () => fromJson(k, column, `${path}.${/^[A-Za-z_]\w*$/.test(k) ? k : `"${k.replace(/(["\\])/g, '\\$1')}"`}`, v)));
}

/** A VARIANT is read like structs and lists: payload.customer.tags[1] */
function fromVariant(label: string, sql: string, value: unknown): TreeItem {
    if (!isBranch(value)) { return leaf(label, sql, value); }
    if (Array.isArray(value)) { return branch(label, sql, 'list', value.map((v, i) => () => fromVariant(String(i + 1), `${sql}[${i + 1}]`, v))); }
    return branch(label, sql, 'object', Object.entries(value).map(([k, v]) => () => fromVariant(k, `${sql}.${ident(k)}`, v)));
}
