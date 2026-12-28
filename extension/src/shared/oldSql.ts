// Rewrites SQL written for DuckDB 1.x so it means the same in DuckDB 2.0: lambdas written with
// an arrow, which 2.0 refuses, and ~ patterns, which used to match the whole text.

export interface UpdatedSql {
    sql: string;
    /** The same change piece by piece, by positions in the original */
    edits: { start: number; end: number; text: string }[];
    lambdas: number;
    patterns: number;
    /** ~ comparisons whose pattern isn't plain text, which are left as they are */
    unsure: number;
}

/** Whether an error comes from SQL written for DuckDB 1.x */
export const isOldSqlError = (message: string) => message.includes('DuckDB 2.0 no longer reads');

/** Functions that take a lambda; an arrow anywhere else reads JSON */
const TAKES_LAMBDA = new Set(['apply', 'array_apply', 'array_filter', 'array_reduce', 'array_transform', 'filter', 'list_apply', 'list_filter', 'list_reduce', 'list_transform', 'reduce']);

// Comments, strings, dollar-quoted strings, names, numbers, operators that contain - or ~, anything else
const TOKEN = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*(?:'|$)|\$\$[\s\S]*?(?:\$\$|$)|"(?:[^"]|"")*(?:"|$)|[A-Za-z_]\w*|\d[\w.]*|->>|->|!?~~\*?|!?~\*?|\s+|[\s\S]/g;

const isBlank = (token: string) => /^(?:\s|--|\/\*)/.test(token);
const isName = (token: string | undefined) => token !== undefined && /^["A-Za-z_]/.test(token);

export function updateSql(sql: string): UpdatedSql {
    const tokens = sql.match(TOKEN) ?? [];
    const edits: UpdatedSql['edits'] = [];
    const starts: number[] = [];
    tokens.reduce((at, token) => { starts.push(at); return at + token.length; }, 0);
    let lambdas = 0, patterns = 0, unsure = 0;
    /** Brackets we are in: whether they hold the arguments of a function that takes a lambda, and which argument it is */
    const open: { takesLambda: boolean; method: boolean; argument: number }[] = [];
    const before: string[] = [];
    const next = (from: number) => { let i = from; while (i < tokens.length && isBlank(tokens[i])) { i++; } return i; };

    /** A lambda's parameters at `from` (`x ->` or `(x, y) ->`), and where its body starts */
    const parameters = (from: number): { names: string[]; end: number } | undefined => {
        let i = next(from);
        const names: string[] = [];
        if (tokens[i] === '(') {
            do {
                i = next(i + 1);
                if (!isName(tokens[i])) { return undefined; }
                names.push(tokens[i]);
                i = next(i + 1);
            } while (tokens[i] === ',');
            if (tokens[i] !== ')') { return undefined; }
        } else if (isName(tokens[i])) {
            names.push(tokens[i]);
        } else {
            return undefined;
        }
        i = next(i + 1);
        return tokens[i] === '->' ? { names, end: i + 1 } : undefined;
    };

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (isBlank(token)) { continue; }
        if (token === '(') {
            const name = before.at(-1), method = before.at(-2) === '.';
            open.push({ takesLambda: isName(name) && TAKES_LAMBDA.has(name!.toLowerCase()), method, argument: 0 });
        } else if (token === '[' || token === '{') {
            open.push({ takesLambda: false, method: false, argument: 0 });
        } else if (token === ')' || token === ']' || token === '}') {
            open.pop();
        } else if (token === ',' && open.length) {
            open[open.length - 1].argument++;
        } else if (token === '~' || token === '!~') {
            const at = next(i + 1), pattern = tokens[at];
            if (pattern?.startsWith('\'')) {
                const whole = wholeText(pattern);
                if (whole !== pattern) { edits.push({ start: starts[at], end: starts[at] + pattern.length, text: whole }); patterns++; }
            } else if (isName(before.at(-1)) || /^[)\]']/.test(before.at(-1) ?? '')) {
                // Not the ~ that flips the bits of a number
                unsure++;
            }
        }
        before.push(token);
        // An argument starts here
        const inside = open.at(-1);
        if ((token === '(' || token === ',') && inside?.takesLambda && (inside.argument > 0 || inside.method)) {
            const found = parameters(i + 1);
            if (found) {
                const space = /^\s/.test(tokens[found.end] ?? ' ') ? '' : ' ';
                edits.push({ start: starts[next(i + 1)], end: starts[found.end] ?? sql.length, text: `lambda ${found.names.join(', ')}:${space}` });
                before.push(':');
                lambdas++;
                i = found.end - 1;
            }
        }
    }
    let updated = '', at = 0;
    for (const { start, end, text } of edits) {
        updated += sql.slice(at, start) + text;
        at = end;
    }
    return { sql: updated + sql.slice(at), edits, lambdas, patterns, unsure };
}

/** The pattern, made to match the whole text */
function wholeText(pattern: string): string {
    const text = pattern.slice(1, -1);
    const anchored = /^\^\(\?:[\s\S]*\)\$$/.test(text) || (/^\^[^|]*[^\\|]\$$/.test(text));
    return anchored ? pattern : `'^(?:${text})$'`;
}

/** What was done, for a message */
export function describeUpdate({ lambdas, patterns, unsure }: UpdatedSql): string {
    const count = (n: number, one: string) => n ? `${n} ${one}${n === 1 ? '' : 's'}` : '';
    const done = [count(lambdas, 'lambda'), count(patterns, 'pattern')].filter(Boolean).join(' and ');
    const left = unsure ? ` ${unsure === 1 ? 'One ~ comparison doesn\'t' : `${unsure} ~ comparisons don't`} use a plain text pattern: in DuckDB 2.0 ~ matches part of the text, so check ${unsure === 1 ? 'it' : 'them'}.` : '';
    return `${done ? `Updated ${done} for DuckDB 2.0.` : 'Nothing here needs updating for DuckDB 2.0.'}${left}`;
}
