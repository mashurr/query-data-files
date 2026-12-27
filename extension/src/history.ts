import * as vscode from 'vscode';
import { withEntry } from './shared/history';
import { HistoryEntry } from './shared/protocol';

const KEY = 'queryHistory';
const MAX_FILES = 200;

/** Histories by file, the file queried last at the end */
type Histories = Record<string, HistoryEntry[]>;

/** Queries that ran on a file in this workspace, the latest first */
export function historyOf(state: vscode.Memento, file: vscode.Uri): HistoryEntry[] {
    return state.get<Histories>(KEY, {})[file.toString()] ?? [];
}

export function addToHistory(state: vscode.Memento, file: vscode.Uri, entry: HistoryEntry) {
    const { [file.toString()]: history = [], ...others } = state.get<Histories>(KEY, {});
    const kept = Object.entries(others).slice(-(MAX_FILES - 1));
    void state.update(KEY, Object.fromEntries([...kept, [file.toString(), withEntry(history, entry)]]));
}
