/** Draws the map as one SVG. The panel, the SVG export and the PNG export all use this drawing. */
import { Estimate } from './pricing/estimate';
import { Layout, CELL } from './layout';
import { FONT, fit, textWidth } from './font';
import { iconSvg } from './icons';

interface Palette { paper: string; ink: string; soft: string; groupFill: string; groupLine: string; netFill: string; netLine: string; subnetFill: string; subnetLine: string; line: string; share: string; track: string; warn: string; bad: string; good: string; onMark: string }
export const LIGHT: Palette = {
    paper: '#ffffff', ink: '#16212c', soft: '#566675', groupFill: '#f4f6f8', groupLine: '#b4c0cb', netFill: '#e6f1fb', netLine: '#5a9fd8', subnetFill: '#ffffff', subnetLine: '#a3c8e8',
    line: '#7d8e9d', share: '#3f83b8', track: '#d5dde4', warn: '#a35b00', bad: '#c0272d', good: '#1f7a3a', onMark: '#ffffff'
};
export const DARK: Palette = {
    paper: '#151c23', ink: '#e9eff4', soft: '#a1b0bd', groupFill: '#1d262f', groupLine: '#465666', netFill: '#16304a', netLine: '#4486bd', subnetFill: '#1a2530', subnetLine: '#37648a',
    line: '#7f91a1', share: '#5a9fd8', track: '#36434f', warn: '#eab05c', bad: '#ff8a8a', good: '#6fd08c', onMark: '#151c23'
};

const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const n = (v: number) => Math.round(v * 10) / 10;

export function money(amount: number, currency: string): string {
    // Whole units from a thousand up, else what the currency normally shows (none for yen, three for dinar).
    return new Intl.NumberFormat('en', { style: 'currency', currency, ...(amount >= 1000 && { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }).format(amount);
}

interface RenderOptions { palette: Palette; title?: string; estimate?: Estimate }

export function render(layout: Layout, { palette: c, title, estimate }: RenderOptions): string {
    const head = title ? 62 : 0;
    const width = Math.max(layout.width, title ? 520 : 0), height = layout.height + head;
    const text = (x: number, y: number, size: number, fill: string, s: string, extra = '') => `<text x="${n(x)}" y="${n(y)}" font-size="${size}" fill="${fill}" ${extra}>${esc(s)}</text>`;
    const bold = 'font-weight="600"', middle = 'text-anchor="middle"';
    const icons = new Set<string>();
    const icon = (name: string, x: number, y: number, size: number) => { icons.add(name); return `<use href="#i-${name.replace(/\W/g, '')}" x="${n(x)}" y="${n(y)}" width="${size}" height="${size}"/>`; };
    const body: string[] = [];

    for (const g of layout.groups) {
        const kind = g.group.kind;
        const [fill, stroke] = kind === 'network' ? [c.netFill, c.netLine] : kind === 'subnet' ? [c.subnetFill, c.subnetLine] : [c.groupFill, c.groupLine];
        const nameX = g.x + 38;
        body.push(`<g class="group" data-id="${esc(g.group.id)}"><rect x="${n(g.x)}" y="${n(g.y)}" width="${n(g.w)}" height="${n(g.h)}" rx="${kind === 'subnet' ? 3 : 6}" fill="${fill}" stroke="${stroke}" stroke-width="${kind === 'network' ? 1.5 : 1}" ${kind === 'resourceGroup' ? 'stroke-dasharray="6 4"' : ''}/>`
            + icon(kind === 'network' ? 'Virtual-Networks' : kind === 'subnet' ? 'Subnet' : 'Resource-Groups', g.x + 12, g.y + 10, 19)
            + text(nameX, g.y + 25, 15, c.ink, g.group.title, bold)
            + (g.group.detail ? text(nameX + textWidth(g.group.title, 15, true) + 9, g.y + 25, 13, c.soft, g.group.detail) : '') + '</g>');
    }

    for (const e of layout.edges) {
        body.push(`<g class="edge" data-from="${esc(e.edge.from)}" data-to="${esc(e.edge.to)}"><title>${esc(e.edge.label)}</title>`
            + `<path d="${rounded(e.points)}" fill="none" stroke="${c.line}" stroke-width="1.4"/>${arrow(e.points, c.line)}</g>`);
    }

    const total = estimate?.monthly ?? 0;
    for (const p of layout.nodes) {
        const { node } = p, mid = p.x + p.w / 2, iconX = mid - CELL.icon / 2;
        const many = node.countUnknown ? '×?' : node.count > 1 ? `×${node.count}` : '';
        const lines: string[] = [text(mid, p.y + 60, 14, c.ink, fit(node.name, p.w, 14, true), `${bold} ${middle}`), text(mid, p.y + 75, 12, c.soft, fit(node.typeLabel, p.w, 12), middle)];
        let y = p.y + 90, { fact } = node;
        if (node.fact && node.sizeWas) {
            // Both sizes when they fit on one line, else the new one.
            const both = `${node.sizeWas} → ${node.fact}`.replace(/Standard_/g, '');
            if (textWidth(both, 12, true) <= p.w) { fact = both; }
        }
        if (fact) { lines.push(text(mid, y, 12, node.was === undefined ? c.soft : c.good, fit(fact, p.w, 12, node.was !== undefined), node.was === undefined ? middle : `${bold} ${middle}`)); y += 16; }
        if (node.status === 'priced') {
            const share = total ? node.monthly / total : 0;
            const now = money(node.monthly, estimate!.currency), was = node.was === undefined ? '' : money(node.was, estimate!.currency);
            const wide = was ? (textWidth(was, 12) + 5) / 2 : 0;
            lines.push(text(mid - wide, y + 1, 14, was ? c.good : c.ink, now, `${bold} ${middle}`)
                + (was && text(mid - wide + textWidth(now, 14, true) / 2 + 5, y + 1, 12, c.soft, was, 'text-decoration="line-through"'))
                + `<rect x="${n(mid - 40)}" y="${n(y + 7)}" width="80" height="4" fill="${c.track}"/><rect x="${n(mid - 40)}" y="${n(y + 7)}" width="${n(80 * share)}" height="4" fill="${c.share}"/>`);
        } else if (node.status === 'usage' || node.status === 'unpriced') {
            lines.push(text(mid, y, 12, node.status === 'usage' ? c.soft : c.warn, node.status === 'usage' ? 'billed by use' : 'price unknown', middle));
        }
        let mark = '';
        if (node.severity) {
            const serious = node.severity === 'critical' || node.severity === 'high', x = iconX - 9, top = p.y - 7;
            mark = (serious ? `<path d="M${n(x)} ${n(top)}l11 19h-22z" fill="${c.bad}" stroke="${c.bad}" stroke-width="2" stroke-linejoin="round"/>` : `<circle cx="${n(x)}" cy="${n(top + 10)}" r="9" fill="${c.warn}"/>`)
                + text(x, top + (serious ? 17 : 14.5), 12, c.onMark, String(node.findingCount), `${bold} ${middle}`);
        }
        body.push(`<g class="node" data-id="${esc(node.id)}"><rect class="hit" x="${n(p.x - 6)}" y="${n(p.y - 8)}" width="${p.w + 12}" height="${p.h + 14}" rx="4" fill="transparent"/>`
            + icon(node.icon, iconX, p.y, CELL.icon) + (many ? text(iconX + CELL.icon + 6, p.y + 15, 14, c.ink, many, bold) : '') + mark + lines.join('') + '</g>');
    }

    let header = '';
    if (title) {
        header = text(32, 46, 26, c.ink, fit(title, width - 330, 26, true), bold);
        if (estimate) {
            header += text(width - 32, 46, 26, c.ink, `${money(estimate.monthly, estimate.currency)} per month`, `${bold} text-anchor="end"`)
                + text(width - 32, 66, 13, c.soft, summary(estimate), 'text-anchor="end"');
        }
    }
    const defs = [...icons].map(name => iconSvg(name).replace(/<svg\b([^>]*)>/, (_, attrs) => `<symbol id="i-${name.replace(/\W/g, '')}" viewBox="${/viewBox="([^"]+)"/.exec(attrs)?.[1] ?? '0 0 18 18'}">`).replace(/<\/svg>\s*$/, '</symbol>')).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${n(width)}" height="${n(height)}" viewBox="0 0 ${n(width)} ${n(height)}" font-family="'${FONT}', 'Segoe UI', sans-serif">`
        + `<defs>${defs}</defs><rect class="paper" width="100%" height="100%" fill="${c.paper}"/>${header}<g transform="translate(0 ${head})">${body.join('')}</g></svg>`;
}

/** What the total leaves out, in one line. */
export function summary(estimate: Estimate): string {
    const all = [...estimate.resources.values()], count = (s: string) => all.filter(r => r.status === s).length;
    const parts = [`list prices of ${estimate.asOf}`];
    if (count('usage')) { parts.push(`${count('usage')} billed by use not included`); }
    if (count('unpriced')) { parts.push(`${count('unpriced')} without a price`); }
    return parts.join(', ');
}

function rounded(points: [number, number][]): string {
    let d = `M${n(points[0][0])} ${n(points[0][1])}`;
    for (let i = 1; i < points.length - 1; i++) {
        const [a, b, e] = [points[i - 1], points[i], points[i + 1]];
        const toward = (from: [number, number], to: [number, number]) => {
            const length = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1, r = Math.min(7, length / 2);
            return [n(from[0] + (to[0] - from[0]) / length * r), n(from[1] + (to[1] - from[1]) / length * r)];
        };
        d += `L${toward(b, a).join(' ')}Q${n(b[0])} ${n(b[1])} ${toward(b, e).join(' ')}`;
    }
    const last = points[points.length - 1];
    return `${d}L${n(last[0])} ${n(last[1])}`;
}

function arrow(points: [number, number][], color: string): string {
    const [x, y] = points[points.length - 1], before = points[points.length - 2];
    const angle = Math.atan2(y - before[1], x - before[0]) * 180 / Math.PI;
    return `<path d="M0 0L-8 -4V4z" fill="${color}" transform="translate(${n(x)} ${n(y)}) rotate(${n(angle)})"/>`;
}
