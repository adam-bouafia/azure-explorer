import * as fs from 'fs';
import { FONT, FONT_FILES } from './font';

let ready: Promise<typeof import('@resvg/resvg-wasm')> | undefined;

/** PNG at double size, made without a browser. The same drawing and font on every computer. */
export async function toPng(svg: string): Promise<Uint8Array> {
    ready ??= (async () => {
        const resvg = await import('@resvg/resvg-wasm');
        await resvg.initWasm(fs.readFileSync(require.resolve('@resvg/resvg-wasm/index_bg.wasm')));
        return resvg;
    })();
    const { Resvg } = await ready;
    const width = Number(/<svg[^>]* width="([\d.]+)"/.exec(svg)?.[1] ?? 1000), height = Number(/<svg[^>]* height="([\d.]+)"/.exec(svg)?.[1] ?? 1000);
    const zoom = Math.min(2, 12000 / Math.max(width, height));
    const image = new Resvg(svg, { fitTo: { mode: 'zoom', value: zoom }, font: { fontBuffers: FONT_FILES.map(f => fs.readFileSync(f)), defaultFontFamily: FONT } });
    try { return image.render().asPng(); } finally { image.free(); }
}
