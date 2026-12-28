import * as fs from 'fs';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { Format } from './shared/protocol';

/** Ways to read a file DuckDB's defaults give up on, tried one after another */
export type Repair = 'encoding' | 'types' | 'lines';

/** The repair that DuckDB's message about this file calls for */
export function repairFor(format: Format, file: string, message: string): Repair | undefined {
    if (format === 'xlsx') { return message.includes('read_xlsx: Failed to parse cell') ? 'types' : undefined; }
    // A query can read other files too; their problems aren't this file's. Windows paths can come back with other slashes.
    const plain = (text: string) => text.replace(/\\+/g, '/');
    if (!['csv', 'tsv', 'json'].includes(format) || !plain(message).includes(plain(file))) { return undefined; }
    if (/not utf-8 encoded|invalid (utf-?8|unicode)/i.test(message)) { return 'encoding'; }
    if (/Error when converting column|JSON transform error/.test(message)) { return 'types'; }
    if (/CSV Error|Error when sniffing|Malformed JSON/.test(message)) { return 'lines'; }
    return undefined;
}

export async function isUtf8(file: string): Promise<boolean> {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    try {
        for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) { decoder.decode(chunk, { stream: true }); }
        decoder.decode();
        return true;
    } catch {
        return false;
    }
}

/** Copies a text file as UTF-8 and returns the name of the encoding it was read as */
export async function toUtf8(file: string, copy: string): Promise<string> {
    const head = Buffer.alloc(2);
    const handle = await fs.promises.open(file, 'r');
    await handle.read(head, 0, 2, 0);
    await handle.close();
    // Without a byte order mark, text that isn't UTF-8 is nearly always from Windows or Excel
    const [encoding, name] = head[0] === 0xff && head[1] === 0xfe ? ['utf-16le', 'UTF-16']
        : head[0] === 0xfe && head[1] === 0xff ? ['utf-16be', 'UTF-16'] : ['windows-1252', 'Windows-1252 (Western European)'];
    const decoder = new TextDecoder(encoding);
    await pipeline(fs.createReadStream(file, { highWaterMark: 1 << 20 }), new Transform({
        transform(chunk, _encoding, done) { done(null, decoder.decode(chunk, { stream: true })); },
        flush(done) { done(null, decoder.decode()); },
    }), fs.createWriteStream(copy));
    return name;
}
