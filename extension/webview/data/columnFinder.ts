// Finds a column in a wide table by typing part of its name, and shows or hides columns.

import { formatCount, h } from '../shared/dom';
import { closeMenu, showPanel } from '../shared/menu';

export interface FoundColumn {
    name: string;
    type: string;
    hidden: boolean;
    /** Percent of NULLs, once known */
    nulls?: number;
}

export interface FinderActions {
    columns(): FoundColumn[];
    show(name: string): void;
    toggle(name: string, hidden: boolean): void;
}

const SHOWN = 200;

export class ColumnFinder {
    readonly element = h('input', { type: 'text', className: 'finder', placeholder: 'Find column', 'aria-label': 'Find column', spellcheck: 'false', hidden: true });
    private active = 0;
    private found: FoundColumn[] = [];
    private panel: HTMLElement | undefined;

    constructor(private readonly actions: FinderActions) {
        const input = this.element;
        input.addEventListener('focus', () => this.open());
        input.addEventListener('mousedown', () => { if (document.activeElement === input) { this.open(); } });
        input.addEventListener('input', () => { this.active = 0; this.open(); });
        input.addEventListener('blur', e => { if (this.panel?.isConnected && !this.panel.contains(e.relatedTarget as Node | null)) { closeMenu(); } });
        input.addEventListener('keydown', e => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { this.move(e.key === 'ArrowDown' ? 1 : -1); }
            else if (e.key === 'Enter') { this.choose(this.active); }
            else { return; }
            e.preventDefault();
        });
    }

    private open() {
        const typed = this.element.value.trim().toLowerCase();
        const all = this.actions.columns();
        // Names that start with the text come first
        const at = (c: FoundColumn) => c.name.toLowerCase().indexOf(typed);
        this.found = all.filter(c => at(c) >= 0);
        if (typed) { this.found.sort((a, b) => Number(at(a) > 0) - Number(at(b) > 0)); }
        const total = this.found.length;
        this.found = this.found.slice(0, SHOWN);
        const items = this.found.map((c, i) => {
            const box = h('input', { type: 'checkbox', checked: !c.hidden, title: c.hidden ? 'Show this column' : 'Hide this column', 'aria-label': `Show ${c.name}`, tabindex: '-1' });
            box.addEventListener('change', () => { this.actions.toggle(c.name, !box.checked); });
            const start = at(c), end = start + typed.length;
            const name = h('span', { className: 'value' }, c.name.slice(0, start), h('b', { text: c.name.slice(start, end) }), c.name.slice(end));
            const row = h('div', { role: 'option', className: `found${c.hidden ? ' hidden-column' : ''}`, 'aria-selected': String(i === this.active) }, box, name,
                h('span', { className: 'count', text: `${c.type.length > 24 ? `${c.type.slice(0, 23)}…` : c.type}${c.nulls ? ` · ${c.nulls < 1 ? '<1' : Math.round(c.nulls)}% NULL` : ''}` }));
            row.addEventListener('mousedown', e => {
                if (e.target === box) { return; }
                e.preventDefault();
                this.choose(i);
            });
            return row;
        });
        this.panel = h('div', { className: 'finder-panel' },
            h('div', { className: 'finder-list', role: 'listbox', 'aria-label': 'Columns' }, ...items),
            h('div', { className: 'filter-note', text: !total ? 'No column matches' : `${formatCount(total)} of ${formatCount(all.length)} columns${total > SHOWN ? `, the first ${SHOWN} shown` : ''}. Untick to hide.` }));
        const rect = this.element.getBoundingClientRect();
        showPanel(rect.left, rect.bottom + 2, this.panel, this.element);
    }

    private move(by: number) {
        if (!this.panel?.isConnected) { this.open(); return; }
        const rows = this.panel.querySelectorAll('.found');
        if (!rows.length) { return; }
        rows[this.active].setAttribute('aria-selected', 'false');
        this.active = (this.active + by + rows.length) % rows.length;
        rows[this.active].setAttribute('aria-selected', 'true');
        rows[this.active].scrollIntoView({ block: 'nearest' });
    }

    private choose(index: number) {
        const column = this.found[index];
        if (!column) { return; }
        closeMenu();
        this.element.value = '';
        this.element.blur();
        if (column.hidden) { this.actions.toggle(column.name, false); }
        this.actions.show(column.name);
    }
}
