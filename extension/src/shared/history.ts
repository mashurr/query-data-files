import { HistoryEntry } from './protocol';

const MAX_ENTRIES = 50;

/** The history with a query added on top */
export function withEntry(history: HistoryEntry[], entry: HistoryEntry): HistoryEntry[] {
    const [latest] = history;
    // Each click that sorts or filters builds on the one before; only the last of them is kept
    const rest = latest?.base !== undefined && latest.base === entry.base ? history.slice(1) : history;
    return [entry, ...rest.filter(e => e.sql !== entry.sql)].slice(0, MAX_ENTRIES);
}
