// The whole value of the selected cell beside the table: a tree for nested values, wrapped
// text for the rest.

import { DataType } from '@uwdata/flechette';
import { Column } from '../../src/shared/protocol';
import { formatCount, h } from '../shared/dom';
import { post } from '../shared/rpc';
import { formatValue } from '../shared/values';
import { TreeItem, cellTree } from './cellTree';

const OPEN_LEVELS = 2;
const PAGE = 100;
const MIN_WIDTH = 220;

export interface OpenCell {
    row: number;
    column: Column;
    type: DataType;
    value: unknown;
}

export class CellPanel {
    readonly element = h('aside', { className: 'cell-panel', 'aria-label': 'Cell value', hidden: true });
    private selected: HTMLElement | undefined;
    private readonly path = h('code');
    private readonly copyPath = h('button', { className: 'secondary', text: 'Copy Path', title: 'Copy the SQL that reads this value' });
    private readonly footer = h('div', { className: 'cell-path' }, this.path, this.copyPath);

    constructor(private readonly closed: () => void) {
        this.copyPath.addEventListener('click', () => post({ type: 'copy', text: this.path.textContent ?? '', what: 'the path' }));
        this.element.addEventListener('keydown', e => {
            if (e.key === 'Escape') { this.close(); e.stopPropagation(); }
        });
    }

    get isOpen(): boolean { return !this.element.hidden; }

    close() {
        this.element.hidden = true;
        this.closed();
    }

    show({ row, column, type, value }: OpenCell) {
        const text = value === null || value === undefined ? 'NULL' : formatValue(value, type);
        const copy = h('button', { className: 'secondary', text: 'Copy' });
        copy.addEventListener('click', () => post({ type: 'copy', text: value === null || value === undefined ? '' : text, what: 'the value' }));
        const close = h('button', { className: 'link', text: '×', title: 'Close', 'aria-label': 'Close' });
        close.addEventListener('click', () => this.close());
        const grip = h('div', { className: 'cell-grip', title: 'Drag to resize' });
        grip.addEventListener('pointerdown', e => this.resize(e, grip));

        const tree = cellTree(column.name, value, type, column.type);
        this.selected = undefined;
        this.footer.hidden = !tree;
        this.element.replaceChildren(grip,
            h('div', { className: 'cell-title' }, h('strong', { text: column.name }), h('span', { className: 'meta', text: `row ${formatCount(row + 1)}` }), h('span', { className: 'spacer' }), copy, close),
            tree ? this.tree(tree) : h('pre', { className: value === null || value === undefined ? 'cell-text null' : 'cell-text', text }),
            this.footer);
        this.element.hidden = false;
        const first = this.element.querySelector<HTMLElement>('[role=treeitem]');
        if (first) { this.select(first); }
    }

    // ---------- Tree ----------

    private tree(root: TreeItem): HTMLElement {
        const host = h('div', { className: 'cell-tree', role: 'tree', 'aria-label': `Value of ${root.label}` });
        this.add(host, root, 0);
        host.addEventListener('click', e => {
            const more = (e.target as Element).closest('button');
            if (more) { return; }
            const row = (e.target as Element).closest<HTMLElement>('[role=treeitem]');
            if (!row) { return; }
            if ((e.target as Element).closest('.twist')) { this.toggle(row); }
            this.select(row, true);
        });
        host.addEventListener('dblclick', e => { const row = (e.target as Element).closest<HTMLElement>('[role=treeitem]'); if (row) { this.toggle(row); } });
        host.addEventListener('keydown', e => this.key(e, host));
        return host;
    }

    private items = new WeakMap<HTMLElement, { item: TreeItem; depth: number }>();

    private add(host: HTMLElement, root: TreeItem, depth: number) {
        for (const row of this.rows(root.items(0, PAGE), depth)) { host.append(row); }
        if (root.size! > PAGE) { host.append(this.more(root, depth, PAGE)); }
        if (!root.size) { host.append(h('div', { className: 'cell-empty', text: root.kind === 'list' ? 'Empty list' : 'Nothing in it' })); }
    }

    /** Rows for items and, a few levels down, what's in them */
    private rows(items: TreeItem[], depth: number): HTMLElement[] {
        return items.flatMap(item => {
            const row = this.row(item, depth);
            return item.size && depth + 1 < OPEN_LEVELS && item.size <= PAGE ? [row, ...this.expand(row)] : [row];
        });
    }

    private row(item: TreeItem, depth: number): HTMLElement {
        const nested = item.size !== undefined;
        const value = nested ? h('span', { className: 'size', text: item.kind === 'list' ? `${formatCount(item.size!)} item${item.size === 1 ? '' : 's'}` : item.size ? '' : '{}' })
            : h('span', { className: `value ${item.kind}`, text: item.kind === 'string' ? `"${item.text}"` : item.text });
        const row = h('div', { role: 'treeitem', tabindex: '-1', 'aria-level': depth + 1, 'aria-selected': 'false', style: `padding-left:${6 + depth * 14}px` },
            h('span', { className: 'twist', 'aria-hidden': 'true' }), h('span', { className: 'key', text: item.label }), value);
        if (item.size) { row.setAttribute('aria-expanded', 'false'); }
        this.items.set(row, { item, depth });
        return row;
    }

    private more(parent: TreeItem, depth: number, from: number): HTMLElement {
        const left = parent.size! - from;
        const button = h('button', { className: 'link', style: `margin-left:${20 + depth * 14}px`, text: `Show ${formatCount(Math.min(PAGE, left))} more of ${formatCount(left)}` });
        button.addEventListener('click', () => {
            button.replaceWith(...this.rows(parent.items(from, from + PAGE), depth), ...(left > PAGE ? [this.more(parent, depth, from + PAGE)] : []));
        });
        return button;
    }

    private expand(row: HTMLElement): HTMLElement[] {
        const { item, depth } = this.items.get(row)!;
        row.setAttribute('aria-expanded', 'true');
        return [...this.rows(item.items(0, PAGE), depth + 1), ...(item.size! > PAGE ? [this.more(item, depth + 1, PAGE)] : [])];
    }

    private toggle(row: HTMLElement, open = row.getAttribute('aria-expanded') === 'false') {
        const now = row.getAttribute('aria-expanded');
        if (now === null || open === (now === 'true')) { return; }
        if (open) { row.after(...this.expand(row)); return; }
        row.setAttribute('aria-expanded', 'false');
        const level = Number(row.getAttribute('aria-level'));
        const deeper = (next: Element | null) => next && (next.tagName === 'BUTTON' ? parseInt((next as HTMLElement).style.marginLeft) > 6 + level * 14 : Number(next.getAttribute('aria-level')) > level);
        while (deeper(row.nextElementSibling)) { row.nextElementSibling!.remove(); }
    }

    private select(row: HTMLElement, focus = false) {
        this.selected?.setAttribute('aria-selected', 'false');
        this.selected?.setAttribute('tabindex', '-1');
        this.selected = row;
        row.setAttribute('aria-selected', 'true');
        row.setAttribute('tabindex', '0');
        this.path.textContent = this.items.get(row)!.item.sql;
        if (focus) { row.focus({ preventScroll: true }); row.scrollIntoView({ block: 'nearest' }); }
    }

    private key(e: KeyboardEvent, host: HTMLElement) {
        const row = this.selected;
        if (!row || !(e.target as Element).matches('[role=treeitem]')) { return; }
        const all = [...host.querySelectorAll<HTMLElement>('[role=treeitem]')], at = all.indexOf(row);
        const go = (next: HTMLElement | undefined) => { if (next) { this.select(next, true); } };
        const parent = () => all.slice(0, at).reverse().find(r => Number(r.getAttribute('aria-level')) < Number(row.getAttribute('aria-level')));
        switch (e.key) {
            case 'ArrowDown': go(all[at + 1]); break;
            case 'ArrowUp': go(all[at - 1]); break;
            case 'Home': go(all[0]); break;
            case 'End': go(all[all.length - 1]); break;
            case 'ArrowRight': if (row.getAttribute('aria-expanded') === 'true') { go(all[at + 1]); } else { this.toggle(row, true); } break;
            case 'ArrowLeft': if (row.getAttribute('aria-expanded') === 'true') { this.toggle(row, false); } else { go(parent()); } break;
            case 'Enter': case ' ': this.toggle(row); break;
            default: return;
        }
        e.preventDefault();
    }

    private resize(e: PointerEvent, grip: HTMLElement) {
        e.preventDefault();
        const start = e.clientX, width = this.element.offsetWidth, most = this.element.parentElement!.clientWidth - MIN_WIDTH;
        const move = (ev: PointerEvent) => { this.element.style.width = `${Math.max(MIN_WIDTH, Math.min(most, width + start - ev.clientX))}px`; };
        grip.setPointerCapture(e.pointerId);
        grip.addEventListener('pointermove', move);
        grip.addEventListener('pointerup', () => grip.removeEventListener('pointermove', move), { once: true });
    }
}
