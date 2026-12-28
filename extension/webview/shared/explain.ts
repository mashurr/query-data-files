// DuckDB's error messages in fewer words, with the names someone may have meant.

import { ident } from '../../src/shared/names';

export interface Explanation {
    title: string;
    /** Replacements for the word the error is about, the closest first */
    fixes: string[];
}

const MAX_FIXES = 3;

/** `columns` are the file's, for messages that don't list what they could have been about */
export function explain(message: string, columns: string[] = []): Explanation {
    const absent = /does not have a column named "((?:[^"]|"")*)"/.exec(message);
    if (absent) { return { title: `There's no column called ${absent[1]}.`, fixes: close(absent[1], columns) }; }
    const file = /No files found that match the pattern "([^"]*)"/.exec(message);
    if (file) { return { title: `There's no file called ${file[1]}.`, fixes: [] }; }
    const missing = /Referenced (?:column|table) "((?:[^"]|"")*)" not found/.exec(message);
    if (missing) {
        const candidates = /Candidate (?:bindings|tables): (.*)/.exec(message)?.[1] ?? '';
        const names = [...candidates.matchAll(/"((?:[^"]|"")*)"/g)].map(m => m[1].split('.').pop()!);
        return { title: `There's no ${/Referenced table/.test(message) ? 'table' : 'column'} called ${missing[1]}.`, fixes: close(missing[1], names) };
    }
    const unknown = /(Table|Function|Type|Schema) with name "?([^\s"]+)"? does not exist/.exec(message);
    if (unknown) {
        const meant = /Did you mean "([^"]+)"/.exec(message)?.[1];
        return { title: `There's no ${unknown[1].toLowerCase()} called ${unknown[2]}.`, fixes: meant ? close(unknown[2], [meant]) : [] };
    }
    const near = /syntax error at or near "([^"]*)"/.exec(message);
    if (near) { return { title: `The query can't be read from ${near[1]} on.`, fixes: [] }; }
    if (/syntax error at end of input/.test(message)) { return { title: 'The query stops too early.', fixes: [] }; }
    const convert = /Could not convert string ["'](.*?)["'] to '?(\w+)'?/.exec(message);
    if (convert) { return { title: `"${convert[1]}" can't be converted to ${convert[2]}. TRY_CAST gives NULL for values like it.`, fixes: [] }; }
    // The first line says the most; the kind of error in front of it says little
    return { title: message.split('\n')[0].replace(/^(?:[A-Z][A-Za-z]+ )+Error: /, ''), fixes: [] };
}

/** The wrong part of a query with a name in it replaced, keeping a table in front or arguments after it */
export function applyFix(wrong: string, message: string, name: string): string {
    const call = /^[A-Za-z_]\w*(?=\s*\()/.exec(wrong);
    if (call) { return name + wrong.slice(call[0].length); }
    const dot = wrong.indexOf('.');
    if (dot > 0 && /Referenced table/.test(message)) { return ident(name) + wrong.slice(dot); }
    return wrong.slice(0, wrong.lastIndexOf('.') + 1) + ident(name);
}

/** Names that are likely what was meant, not just whatever else exists */
function close(typed: string, names: string[]): string[] {
    const word = typed.toLowerCase();
    return [...new Set(names)]
        .map(name => ({ name, far: distance(word, name.toLowerCase()) }))
        .filter(({ name, far }) => (far < word.length && far <= Math.max(1, Math.floor(word.length / 3))) || (word.length > 2 && name.toLowerCase().includes(word)))
        .sort((a, b) => a.far - b.far)
        .slice(0, MAX_FIXES)
        .map(({ name }) => name);
}

/** Letters to add, drop, change or swap to get from one word to the other */
function distance(a: string, b: string): number {
    const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) { rows[0][j] = j; }
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
            rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) { rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1); }
        }
    }
    return rows[a.length][b.length];
}
