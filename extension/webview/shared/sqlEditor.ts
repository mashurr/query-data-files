// A SQL text box with colours: a normal textarea, so typing, undo and screen readers work as
// usual, over a layer that draws the same text in colour.

import { h } from './dom';
import { coloured } from './highlight';

export class SqlEditor {
    readonly element: HTMLElement;
    private readonly layer = h('div', { className: 'sql-layer', 'aria-hidden': 'true' });

    constructor(readonly input: HTMLTextAreaElement) {
        this.element = h('div', { className: 'sql-editor' }, this.layer, input);
        input.classList.add('sql');
        input.addEventListener('input', () => this.refresh());
        input.addEventListener('scroll', () => this.align());
        new ResizeObserver(() => this.align()).observe(input);
        this.refresh();
    }

    /** Redraws the colours; needed after setting `input.value` from code */
    refresh() {
        // The last line break needs something after it to take up a line
        this.layer.replaceChildren(...coloured(this.input.value), '\n');
        this.align();
    }

    /** Keeps both layers wrapping and scrolled alike, also when the textarea shows a scrollbar */
    private align() {
        const { input, layer } = this;
        layer.style.width = `${input.clientWidth}px`;
        layer.style.height = `${input.clientHeight}px`;
        layer.scrollTop = input.scrollTop;
    }
}
