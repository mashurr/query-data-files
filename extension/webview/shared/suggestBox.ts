// The list of suggestions under the cursor of a SQL box.

import { Column } from '../../src/shared/protocol';
import { h } from './dom';
import { engine } from './rpc';
import { SqlEditor } from './sqlEditor';
import { Place, SqlFunction, Suggestion, clauseSuggestions, columnSuggestion, definedNames, functionSuggestion, keywordSuggestions, placeAt, rank, relations } from './suggest';
import { decode } from './values';

/** What a SQL box can offer besides functions and keywords */
export interface SuggestSource {
    /** Tables that can follow FROM, e.g. `this` */
    tables(): string[];
    /** Columns of the table the query reads by default */
    columns(): Column[];
    /** Data files that can be queried by path */
    files?(): Promise<string[]>;
    /** Columns of another table or file in the query */
    describe?(ref: string): Promise<Column[]>;
    /** Values of a column that start with what is typed */
    values?(column: string, start: string): Promise<string[]>;
}

const DELAY_MS = 60;
const SHOWN = 50;

let functions: Promise<SqlFunction[]> | undefined;

/** DuckDB's functions, without operators and those only its own tools use */
function loadFunctions(): Promise<SqlFunction[]> {
    functions ??= engine('describe', 'rows', { sql: `SELECT function_name, any_value(function_type), coalesce(any_value(description), '') FROM duckdb_functions()
        WHERE regexp_full_match(function_name, '[a-z][a-z0-9_]*') AND NOT regexp_matches(function_name, '^(pg_|duckdb_|has_|pragma_|storage_info|json_execute|add_|sql_auto|test_|which_)')
          AND function_type IN ('scalar', 'aggregate', 'table', 'macro', 'table_macro') GROUP BY 1` }).then(reply => {
        if (!reply.ok) { functions = undefined; return []; }
        const d = decode(reply.body);
        return Array.from({ length: d.rows }, (_, i) => ({ name: String(d.columns[0][i]), kind: d.columns[1][i] === 'aggregate' ? 'aggregate' : 'function', help: String(d.columns[2][i]) }));
    });
    return functions;
}

let nextId = 0;

export class SuggestBox {
    private readonly list = h('div', { className: 'suggest-list', role: 'listbox', 'aria-label': 'Suggestions' });
    private readonly help = h('div', { className: 'suggest-help' });
    private readonly popup = h('div', { className: 'suggest', hidden: true }, this.list, this.help);
    private readonly id = `suggest-${++nextId}`;
    private items: Suggestion[] = [];
    private active = 0;
    private from = 0;
    private token = 0;
    private timer = 0;

    constructor(private readonly editor: SqlEditor, private readonly source: SuggestSource) {
        const input = editor.input;
        this.list.id = this.id;
        input.setAttribute('aria-autocomplete', 'list');
        input.setAttribute('aria-controls', this.id);
        editor.element.append(this.popup);
        input.addEventListener('input', e => {
            // Only typing asks for suggestions; pasting, undo and code that sets the text don't
            const typed = (e as InputEvent).inputType;
            if (typed === 'insertText' || (typed?.startsWith('delete') && this.isOpen)) { this.later(); } else { this.close(); }
        });
        input.addEventListener('keydown', e => this.key(e));
        input.addEventListener('blur', () => this.close());
        input.addEventListener('scroll', () => this.close());
        input.addEventListener('mousedown', () => this.close());
        // Keeps the focus in the text box
        this.popup.addEventListener('mousedown', e => {
            e.preventDefault();
            const option = (e.target as HTMLElement).closest<HTMLElement>('[role=option]');
            if (option) { this.accept(Number(option.dataset.index)); }
        });
    }

    get isOpen(): boolean { return !this.popup.hidden; }

    private later() {
        clearTimeout(this.timer);
        this.timer = window.setTimeout(() => void this.update(false), DELAY_MS);
    }

    /** `asked` with Ctrl+Space, which also lists everything before a word is typed */
    private async update(asked: boolean) {
        const token = ++this.token;
        const { value, selectionStart: cursor, selectionEnd } = this.editor.input;
        const place = placeAt(value, cursor);
        const waits = place.kind === 'name' && !place.word;
        if (cursor !== selectionEnd || place.kind === 'none' || (waits && !asked)) { this.close(); return; }
        const items = await this.find(value, cursor, place);
        if (token !== this.token) { return; }
        this.show(items, place.from);
    }

    private async find(sql: string, cursor: number, place: Exclude<Place, { kind: 'none' }>): Promise<Suggestion[]> {
        const { source } = this;
        // The word being typed isn't part of the query yet: in `FROM this WHE` it would be an alias
        const rest = sql.slice(0, place.from) + sql.slice(cursor), at = place.from;
        const text = (values: string[], detail: string): Suggestion[] => {
            const closed = sql[cursor] === '\'';
            return values.map(v => ({ label: v, insert: v.replace(/'/g, '\'\'') + (closed ? '' : '\''), detail }));
        };
        switch (place.kind) {
            case 'file': return rank(place.word, [text(await source.files?.() ?? [], 'file')], SHOWN);
            case 'value': return text(await source.values?.(place.column, place.word) ?? [], 'value');
            case 'member': {
                const owner = relations(rest, at).find(r => r.alias === place.owner) ?? { ref: place.owner };
                return rank(place.word, [(await this.columnsOf(owner.ref)).map(columnSuggestion)], SHOWN);
            }
            case 'table': {
                const names = [...definedNames(rest, at).tables, ...source.tables()];
                const files = (await source.files?.() ?? []).map(f => ({ label: f, insert: `'${f.replace(/'/g, '\'\'')}'`, detail: 'file' }));
                return rank(place.word, [names.map(n => ({ label: n, insert: n, detail: 'table' })), files], SHOWN);
            }
            case 'name': {
                const used = relations(rest, at);
                const others = [...new Set(used.map(r => r.ref))];
                const columns = (used.length ? (await Promise.all(others.map(r => this.columnsOf(r)))).flat() : source.columns()).map(columnSuggestion);
                const defined = definedNames(rest, at).columns.map(name => columnSuggestion({ name, type: 'column' }));
                const aliases = used.filter(r => r.alias).map(r => ({ label: r.alias!, insert: r.alias!, detail: 'table' }));
                // People who type keywords in small letters get them in small letters
                const lower = place.word !== '' && place.word === place.word.toLowerCase() && !/\b[A-Z]{3,}\b/.test(sql);
                const cased = (list: Suggestion[]) => lower ? list.map(k => ({ ...k, insert: k.insert.toLowerCase() })) : list;
                const names = [columns, defined, aliases, (await loadFunctions()).map(functionSuggestion)];
                const clauses = [cased(clauseSuggestions), cased(keywordSuggestions)];
                return rank(place.word, place.follows ? [...clauses, ...names] : [...names, ...clauses], SHOWN);
            }
        }
    }

    private async columnsOf(ref: string): Promise<Column[]> {
        if (this.source.tables()[0] === ref) { return this.source.columns(); }
        return await this.source.describe?.(ref) ?? [];
    }

    private show(items: Suggestion[], from: number) {
        this.items = items;
        this.from = from;
        this.active = 0;
        if (!items.length) { this.close(); return; }
        this.list.replaceChildren(...items.map((s, i) => h('div', { role: 'option', id: `${this.id}-${i}`, 'data-index': i, 'aria-selected': String(i === 0) },
            h('span', { className: 'label', text: s.label }), h('span', { className: 'detail', text: s.detail }))));
        this.popup.hidden = false;
        this.editor.input.setAttribute('aria-expanded', 'true');
        const { left, bottom } = this.editor.positionOf(from);
        this.popup.style.top = `${bottom + 2}px`;
        this.popup.style.left = `${Math.max(0, Math.min(left - 8, this.editor.element.clientWidth - this.popup.offsetWidth))}px`;
        this.list.scrollTop = 0;
        this.select(0);
    }

    private select(index: number) {
        const options = this.list.children;
        options[this.active]?.setAttribute('aria-selected', 'false');
        this.active = (index + this.items.length) % this.items.length;
        options[this.active].setAttribute('aria-selected', 'true');
        options[this.active].scrollIntoView({ block: 'nearest' });
        this.editor.input.setAttribute('aria-activedescendant', `${this.id}-${this.active}`);
        const help = this.items[this.active].help;
        this.help.textContent = help ?? '';
        this.help.hidden = !help;
    }

    close() {
        clearTimeout(this.timer);
        this.token++;
        if (!this.isOpen) { return; }
        this.popup.hidden = true;
        this.editor.input.setAttribute('aria-expanded', 'false');
        this.editor.input.removeAttribute('aria-activedescendant');
    }

    private accept(index: number) {
        const input = this.editor.input;
        const { insert, detail, back = 0 } = this.items[index];
        input.setSelectionRange(this.from, input.selectionStart);
        const called = back > 0 && input.value[input.selectionEnd] === '(';
        const text = called ? insert.slice(0, -2) : detail === 'keyword' ? `${insert} ` : insert;
        // execCommand keeps the edit in the browser's undo history, unlike setRangeText
        if (!document.execCommand('insertText', false, text)) {
            input.setRangeText(text, this.from, input.selectionEnd, 'end');
            input.dispatchEvent(new Event('input'));
        }
        if (back && !called) { input.setSelectionRange(input.selectionStart - back, input.selectionStart - back); }
        this.close();
    }

    private key(e: KeyboardEvent) {
        if (e.key === ' ' && e.ctrlKey) { e.preventDefault(); void this.update(true); return; }
        if (!this.isOpen) { return; }
        const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
        if (e.key === 'ArrowDown' && plain) { this.select(this.active + 1); }
        else if (e.key === 'ArrowUp' && plain) { this.select(this.active - 1); }
        else if ((e.key === 'Enter' || e.key === 'Tab') && plain && !e.shiftKey) { this.accept(this.active); }
        else if (e.key === 'Escape') { this.close(); }
        else {
            if (/^(Arrow|Home|End|Page)/.test(e.key) || e.key === 'Enter') { this.close(); }
            return;
        }
        e.preventDefault();
        e.stopPropagation();
    }
}
