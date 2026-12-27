// SQL text helpers for queries the views build from clicks.

import { DataType, Type } from '@uwdata/flechette';
import { formatValue } from './values';

export { ident } from '../../src/shared/names';

export function literal(text: string): string {
    return `'${text.replace(/'/g, '\'\'')}'`;
}

/** A SQL literal equal to a value read back from a result, or undefined for nested values */
export function valueLiteral(value: unknown, type: DataType, duckType: string): string | undefined {
    if (value === null || value === undefined || duckType.includes('VARIANT')) { return undefined; }
    switch (type.typeId) {
        case Type.Int: case Type.Float: case Type.Decimal: {
            const text = formatValue(value, type);
            return /^-?\d/.test(text) ? text : `${literal(text)}::${duckType}`;
        }
        case Type.Bool:
            return value ? 'true' : 'false';
        case Type.Utf8: case Type.LargeUtf8: case Type.Utf8View:
            return literal(String(value));
        case Type.Date: case Type.Timestamp: case Type.Time: case Type.Interval:
            return `${literal(formatValue(value, type))}::${duckType}`;
        case Type.Dictionary:
            return valueLiteral(value, type.dictionary, duckType);
        default:
            return undefined;
    }
}

/** Drops trailing semicolons and a trailing `--` comment so the statement can be wrapped */
export function trimStatement(sql: string): string {
    let s = sql.trim();
    for (;;) {
        const before = s.length;
        s = s.replace(/[;\s]+$/, '');
        const lineStart = s.lastIndexOf('\n') + 1;
        const comment = lineComment(s.slice(lineStart));
        if (comment >= 0) { s = s.slice(0, lineStart + comment); }
        if (s.length === before) { return s; }
    }
}

function lineComment(line: string): number {
    let quote = '';
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quote) { if (c === quote) { quote = ''; } continue; }
        if (c === '\'' || c === '"') { quote = c; continue; }
        if (c === '-' && line[i + 1] === '-') { return i; }
    }
    return -1;
}
