// How a column's numbers are shown: thousands separators, and as many decimals as its
// values have use for. Only the display is rounded; copying, filtering and exporting use the
// value itself.

import { DataType, Type } from '@uwdata/flechette';
import { formatValue } from './values';

export interface NumberFormat {
    /** Decimals every value gets, so they line up */
    decimals: number;
    /** Decimals a value further down can have when it needs them */
    most: number;
    separators: boolean;
}

/** Numbers that name something rather than count it: separators would get in the way */
const CODE = /(^|_|\b)(id|ids|key|code|no|nr|num|number|zip|zipcode|postcode|postal|phone|mobile|year|isbn|ean|upc|sku|port|lat|lon|lng|latitude|longitude|hash)(_|\b|$)|Id$/i;
/** Smaller numbers read fine without separators, and years stay years */
const SEPARATE_FROM = 10_000;

/** The format for a column of numbers, going by its first values; nothing for other types */
export function numberFormat(name: string, type: DataType, sample: unknown[]): NumberFormat | undefined {
    const t = type.typeId === Type.Dictionary ? type.dictionary : type;
    if (t.typeId !== Type.Int && t.typeId !== Type.Float && t.typeId !== Type.Decimal) { return undefined; }
    const scale = t.typeId === Type.Decimal ? t.scale : 0;
    const values = sample.filter(v => v !== null && v !== undefined).map(v => Number(v) / 10 ** scale).filter(Number.isFinite);
    const largest = values.reduce((max, v) => Math.max(max, Math.abs(v)), 0);
    const separators = largest >= SEPARATE_FROM && !CODE.test(name);
    if (t.typeId !== Type.Float) { return { decimals: scale, most: scale, separators }; }
    // Sums and averages carry digits nobody asked for; the larger the numbers, the fewer matter
    const useful = largest >= 1000 ? 2 : largest >= 1 ? 4 : 6;
    const needed = values.reduce((max, v) => Math.max(max, decimalsOf(v)), 0);
    return CODE.test(name) ? { decimals: needed, most: Math.max(needed, 6), separators } : { decimals: Math.min(needed, useful), most: useful, separators };
}

/** Decimals of a double, leaving out float noise such as 0.1 + 0.2 */
function decimalsOf(v: number): number {
    const [digits, exponent = '0'] = String(Number(v.toPrecision(12))).split('e');
    return Math.max(0, (digits.split('.')[1]?.length ?? 0) - Number(exponent));
}

export function formatNumber(value: unknown, type: DataType, format: NumberFormat): string {
    const plain = formatValue(value, type);
    const t = type.typeId === Type.Dictionary ? type.dictionary : type;
    if (t.typeId === Type.Float) {
        const v = Number(value);
        // Too large or too small for this many decimals
        if (!Number.isFinite(v) || Math.abs(v) >= 1e15) { return plain; }
        const decimals = Math.min(format.most, Math.max(format.decimals, decimalsOf(v)));
        if (v !== 0 && Math.abs(v) < 0.5 * 10 ** -decimals) { return String(Number(v.toPrecision(3))); }
        return separate(v.toFixed(decimals), format.separators);
    }
    return separate(plain, format.separators);
}

function separate(text: string, separators: boolean): string {
    if (!separators) { return text; }
    const [whole, decimals] = text.split('.');
    return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (decimals === undefined ? '' : `.${decimals}`);
}
