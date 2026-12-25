/** Text widths from the bundled font, so labels are cut where they really end. */
import * as fs from 'fs';
import * as path from 'path';

export const FONT = 'Barlow Semi Condensed';
export const FONT_FILES = ['Regular', 'SemiBold'].map(w => path.join(__dirname, '..', 'media', 'fonts', `BarlowSemiCondensed-${w}.ttf`));

/** Reads character widths (in em) from a TrueType file: the hmtx table, looked up through cmap format 4. */
function readWidths(file: string): (code: number) => number {
    const b = fs.readFileSync(file);
    const table: Record<string, number> = {};
    for (let i = 0; i < b.readUInt16BE(4); i++) { table[b.toString('latin1', 12 + i * 16, 16 + i * 16)] = b.readUInt32BE(20 + i * 16); }
    const em = b.readUInt16BE(table.head + 18), metrics = b.readUInt16BE(table.hhea + 34);
    let map = 0;
    for (let i = 0; i < b.readUInt16BE(table.cmap + 2); i++) {
        const at = table.cmap + b.readUInt32BE(table.cmap + 8 + i * 8);
        if (b.readUInt16BE(at) === 4) { map = at; }
    }
    const segments = b.readUInt16BE(map + 6) / 2, ends = map + 14, starts = ends + segments * 2 + 2;
    const deltas = starts + segments * 2, offsets = deltas + segments * 2;
    return code => {
        let glyph = 0;
        for (let s = 0; s < segments; s++) {
            if (code > b.readUInt16BE(ends + s * 2)) { continue; }
            const start = b.readUInt16BE(starts + s * 2);
            if (code < start) { break; }
            const offset = b.readUInt16BE(offsets + s * 2);
            const raw = offset ? b.readUInt16BE(offsets + s * 2 + offset + (code - start) * 2) : code;
            glyph = offset && !raw ? 0 : (raw + b.readUInt16BE(deltas + s * 2)) & 0xffff;
            break;
        }
        return b.readUInt16BE(table.hmtx + Math.min(glyph, metrics - 1) * 4) / em;
    };
}

const readers: ((code: number) => number)[] = [];
export function textWidth(text: string, size: number, bold = false): number {
    const read = readers[+bold] ??= readWidths(FONT_FILES[+bold]);
    return [...text].reduce((sum, ch) => sum + read(Math.min(ch.codePointAt(0)!, 0xffff)), 0) * size;
}

/** Cuts the middle, because the start and the end of a resource name both carry meaning. */
export function fit(text: string, width: number, size: number, bold = false): string {
    if (textWidth(text, size, bold) <= width) { return text; }
    for (let keep = text.length - 1; keep > 1; keep--) {
        const cut = text.slice(0, Math.ceil(keep / 2)) + '…' + text.slice(text.length - Math.floor(keep / 2));
        if (textWidth(cut, size, bold) <= width) { return cut; }
    }
    return '…';
}
