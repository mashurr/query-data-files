// Context menus drawn in the webview, closed by Escape, a click elsewhere or scrolling.

import { h } from './dom';

export interface MenuItem {
    label: string;
    /** Shown on the right, e.g. a row count */
    detail?: string;
    /** The label is SQL */
    code?: boolean;
    title?: string;
    run(): void;
    disabled?: boolean;
}

let open: HTMLElement | undefined;
let openedAt = 0;
let opener: HTMLElement | undefined;
let panelOwner: HTMLElement | undefined;
// Focusing the menu can briefly blur the webview's window; that blur shouldn't close it
const BLUR_GRACE_MS = 250;

/** `back` returns the focus to where it was before the menu opened, unless the choice moved it */
export function closeMenu(back = false) {
    open?.remove();
    open = undefined;
    if (back && (document.activeElement === document.body || !document.activeElement)) { opener?.focus({ preventScroll: true }); }
    opener = undefined;
    panelOwner = undefined;
}

export function showMenu(x: number, y: number, items: (MenuItem | 'separator' | { heading: string })[]) {
    closeMenu();
    const menu = h('div', { className: 'menu', role: 'menu' });
    for (const item of items) {
        if (item === 'separator') {
            menu.append(h('div', { className: 'separator', role: 'separator' }));
            continue;
        }
        if ('heading' in item) {
            menu.append(h('div', { className: 'heading', text: item.heading }));
            continue;
        }
        const button = h('button', { role: 'menuitem', disabled: item.disabled ?? false, title: item.title ?? '' },
            h('span', { className: item.code ? 'label code' : 'label', text: item.label }), item.detail ? h('span', { className: 'detail', text: item.detail }) : null);
        button.addEventListener('click', () => { closeMenu(true); item.run(); });
        menu.append(button);
    }
    place(x, y, menu);
    (menu.querySelector('button:not([disabled])') as HTMLButtonElement | null)?.focus();
    menu.addEventListener('keydown', e => {
        const buttons = [...menu.querySelectorAll<HTMLButtonElement>('button:not([disabled])')];
        const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (e.key === 'ArrowDown') { buttons[(i + 1) % buttons.length]?.focus(); e.preventDefault(); }
        if (e.key === 'ArrowUp') { buttons[(i - 1 + buttons.length) % buttons.length]?.focus(); e.preventDefault(); }
    });
}

function place(x: number, y: number, element: HTMLElement) {
    opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : undefined;
    document.body.append(element);
    const rect = element.getBoundingClientRect();
    element.style.left = `${Math.max(4, Math.min(x, window.innerWidth - rect.width - 4))}px`;
    element.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 4))}px`;
    open = element;
    openedAt = performance.now();
}

/** Shows any content the way a menu is shown; its drop-downs, and clicks on the field it belongs to, don't close it */
export function showPanel(x: number, y: number, content: HTMLElement, owner?: HTMLElement) {
    closeMenu();
    content.classList.add('panel');
    place(x, y, content);
    panelOwner = owner;
}

window.addEventListener('keydown', e => { if (e.key === 'Escape') { closeMenu(true); } });
window.addEventListener('mousedown', e => { if (open && !open.contains(e.target as Node) && !panelOwner?.contains(e.target as Node)) { closeMenu(); } }, true);
window.addEventListener('blur', () => { if (!open?.classList.contains('panel') && performance.now() - openedAt > BLUR_GRACE_MS) { closeMenu(); } });
