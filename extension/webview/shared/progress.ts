// How far a running query is, for the queries DuckDB can estimate.

import { Lane } from '../../src/shared/protocol';
import { h } from './dom';
import { engine } from './rpc';

const POLL_MS = 200;

/** A thin bar that fills while a query runs, and stays empty when DuckDB can't tell how far it is */
export class ProgressBar {
    readonly element = h('div', { className: 'progress', role: 'progressbar', 'aria-label': 'Query progress', 'aria-valuemin': '0', 'aria-valuemax': '100' });
    private readonly fill = h('div');
    private timer = 0;
    private run = 0;
    /** Percent done, once known. Estimates can drop as DuckDB finds more work; this only grows. */
    percent: number | undefined;

    constructor(private readonly lane: Lane) {
        this.element.append(this.fill);
    }

    start() {
        this.stop();
        const run = this.run;
        const poll = async () => {
            const reply = await engine(this.lane, 'progress');
            if (run !== this.run) { return; }
            const percent = reply.ok ? reply.result.percent as number | null : null;
            // Some queries report 0% all the way through, which says nothing
            if (percent !== null && percent >= 1) { this.show(Math.min(99, Math.max(this.percent ?? 0, Math.floor(percent)))); }
            this.timer = window.setTimeout(() => void poll(), POLL_MS);
        };
        this.timer = window.setTimeout(() => void poll(), POLL_MS);
    }

    stop() {
        this.run++;
        clearTimeout(this.timer);
        this.show(undefined);
    }

    private show(percent: number | undefined) {
        this.percent = percent;
        this.fill.style.width = `${percent ?? 0}%`;
        if (percent === undefined) { this.element.removeAttribute('aria-valuenow'); } else { this.element.setAttribute('aria-valuenow', String(percent)); }
    }
}
