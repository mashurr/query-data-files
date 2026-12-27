// Copies a block of cells the way spreadsheets expect it: tabs between columns, a line per row.

import { DataType } from '@uwdata/flechette';
import { Column } from '../../src/shared/protocol';
import { formatCount } from '../shared/dom';
import { post } from '../shared/rpc';
import { formatValue } from '../shared/values';
import { CellRange, Grid } from './grid';

const MAX_CELLS = 500_000;

/** Quotes text that would otherwise split into more cells */
const field = (text: string) => /[\t\n\r"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;

export async function copyCells(grid: Grid, range: CellRange, columns: Column[], types: DataType[], headers: boolean) {
    const width = range.right - range.left + 1, height = range.bottom - range.top + 1;
    const rows = Math.min(height, Math.max(1, Math.floor(MAX_CELLS / width)));
    const lines = headers ? [columns.slice(range.left, range.right + 1).map(c => field(c.name)).join('\t')] : [];
    for await (const { columns: values, from, to } of grid.read(range.top, range.top + rows)) {
        for (let r = from; r < to; r++) {
            const cells: string[] = [];
            for (let c = range.left; c <= range.right; c++) {
                const value = values[c]?.[r];
                cells.push(value === null || value === undefined ? '' : field(formatValue(value, types[c])));
            }
            lines.push(cells.join('\t'));
        }
    }
    const count = rows * width;
    post({ type: 'copy', text: lines.join('\n'), what: `${formatCount(count)} cells${rows < height ? `, the first ${formatCount(rows)} rows` : ''}` });
}
