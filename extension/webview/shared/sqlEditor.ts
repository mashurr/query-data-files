// A SQL text box with colours: a normal textarea, so typing, undo and screen readers work as
// usual, over a layer that draws the same text in colour.

import { Range } from '../../src/shared/protocol';
import { h } from './dom';
import { coloured } from './highlight';

export class SqlEditor {
    readonly element: HTMLElement;
    private problem: Range | undefined;
    private readonly layer = h('div', { className: 'sql-layer', 'aria-hidden': 'true' });

    constructor(readonly input: HTMLTextAreaElement) {
        this.element = h('div', { className: 'sql-editor' }, this.layer, input);
        input.classList.add('sql');
        input.addEventListener('input', () => {
            this.problem = undefined;
            this.refresh();
        });
        input.addEventListener('scroll', () => this.align());
        new ResizeObserver(() => this.align()).observe(input);
        this.refresh();
    }

    /** Redraws the colours; needed after setting `input.value` from code */
    refresh() {
        // The last line break needs something after it to take up a line
        this.layer.replaceChildren(...coloured(this.input.value, this.problem), '\n');
        this.align();
    }

    /** Underlines part of the text until it is edited */
    mark(problem: Range | undefined) {
        this.problem = problem;
        this.refresh();
    }

    /** Where the character at `offset` is drawn, relative to the editor */
    positionOf(offset: number): { left: number; bottom: number } {
        const range = document.createRange();
        const walker = document.createTreeWalker(this.layer, NodeFilter.SHOW_TEXT);
        let rest = offset;
        for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
            if (rest <= node.length) {
                range.setStart(node, rest);
                range.setEnd(node, Math.min(node.length, rest + 1));
                break;
            }
            rest -= node.length;
        }
        const at = range.getClientRects()[0] ?? this.layer.getBoundingClientRect();
        const box = this.element.getBoundingClientRect();
        return { left: at.left - box.left, bottom: at.bottom - box.top };
    }

    /** Keeps both layers wrapping and scrolled alike, also when the textarea shows a scrollbar */
    private align() {
        const { input, layer } = this;
        layer.style.width = `${input.clientWidth}px`;
        layer.style.height = `${input.clientHeight}px`;
        layer.scrollTop = input.scrollTop;
    }
}
