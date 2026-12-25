/** Places boxes and nodes, then routes the lines around them. Plain geometry, no drawing. */
import { Edge, Graph, Group, Node } from './graph';
import { textWidth } from './font';

interface Rect { x: number; y: number; w: number; h: number }
export interface PlacedNode extends Rect { node: Node }
export interface PlacedGroup extends Rect { group: Group; depth: number }
export interface PlacedEdge { edge: Edge; points: [number, number][] }
export interface Layout { width: number; height: number; groups: PlacedGroup[]; nodes: PlacedNode[]; edges: PlacedEdge[] }

export const CELL = { w: 136, h: 122, gapX: 32, gapY: 30, icon: 44 };
const PAD = 28, HEAD = 42, GAP = 36, STEP = 8, MARGIN = 32;

interface Block { w: number; h: number; place(x: number, y: number): void }
interface Packed extends Block { score: number }

export function layout(graph: Graph): Layout {
    const out: Layout = { width: 0, height: 0, groups: [], nodes: [], edges: [] };
    const root = content(graph.root, graph.edges, out, 0);
    root.place(MARGIN, MARGIN);
    out.width = Math.max(root.w, 240) + MARGIN * 2;
    out.height = Math.max(root.h, 120) + MARGIN * 2;
    route(graph.edges, out);
    return out;
}

/** Everything inside a group, packed: child groups first, then the loose nodes as a grid. */
function content(group: Group, edges: Edge[], out: Layout, depth: number): Block {
    const blocks: Block[] = group.groups.map(child => {
        const inner = content(child, edges, out, depth + 1);
        const title = textWidth(child.title, 15, true) + textWidth(child.detail ?? '', 13) + 70;
        const w = Math.max(inner.w + PAD * 2, title, 180), h = HEAD + inner.h + (inner.h ? PAD : 14);
        return { w, h, place(x, y) { out.groups.push({ x, y, w, h, group: child, depth }); inner.place(x + (w - inner.w) / 2, y + HEAD); } };
    });
    blocks.sort((a, b) => b.h - a.h);
    if (!group.nodes.length) { return pack(blocks); }
    const nodes = inOrder(group.nodes, edges);
    let best: Packed | undefined;
    for (let columns = 1; columns <= Math.min(nodes.length, 16); columns++) {
        const option = pack([...blocks, grid(nodes, out, columns)]);
        if (!best || option.score < best.score) { best = option; }
    }
    return best!;
}

function grid(nodes: Node[], out: Layout, columns: number): Block {
    const rows = Math.ceil(nodes.length / columns);
    return {
        w: columns * (CELL.w + CELL.gapX) - CELL.gapX, h: rows * (CELL.h + CELL.gapY) - CELL.gapY,
        place(x, y) {
            nodes.forEach((node, i) => out.nodes.push({ node, x: x + (i % columns) * (CELL.w + CELL.gapX), y: y + Math.floor(i / columns) * (CELL.h + CELL.gapY), w: CELL.w, h: CELL.h }));
        }
    };
}

/** Connected nodes next to each other. */
function inOrder(nodes: Node[], edges: Edge[]): Node[] {
    const byId = new Map(nodes.map(n => [n.id, n]));
    const next = new Map<string, string[]>(nodes.map(n => [n.id, []]));
    for (const e of edges) { if (byId.has(e.from) && byId.has(e.to)) { next.get(e.from)!.push(e.to); next.get(e.to)!.push(e.from); } }
    const done = new Set<string>(), result: Node[] = [];
    const visit = (id: string) => {
        if (done.has(id)) { return; }
        done.add(id); result.push(byId.get(id)!);
        next.get(id)!.sort((a, b) => next.get(a)!.length - next.get(b)!.length).forEach(visit);
    };
    [...nodes].sort((a, b) => Math.sign(next.get(b.id)!.length) - Math.sign(next.get(a.id)!.length) || next.get(a.id)!.length - next.get(b.id)!.length).forEach(n => visit(n.id));
    return result;
}

/** Rows of blocks, at the width that comes closest to a screen's shape. */
function pack(blocks: Block[]): Packed {
    if (!blocks.length) { return { w: 0, h: 0, score: 0, place() { /* empty */ } }; }
    const widths = new Set<number>();
    for (let i = 1, sum = -GAP; i <= blocks.length; i++) { sum += blocks[i - 1].w + GAP; widths.add(sum); }
    const widest = Math.max(...blocks.map(b => b.w));
    let best: { spots: [number, number][]; w: number; h: number; score: number } | undefined;
    for (const limit of new Set([...widths].map(w => Math.max(w, widest)))) {
        let x = 0, y = 0, rowH = 0, w = 0;
        const spots: [number, number][] = [];
        for (const b of blocks) {
            if (x && x + b.w > limit) { x = 0; y += rowH + GAP; rowH = 0; }
            spots.push([x, y]);
            w = Math.max(w, x + b.w); rowH = Math.max(rowH, b.h); x += b.w + GAP;
        }
        const h = y + rowH;
        const score = Math.max(w / 1.5, h) + (w + h) / 50; // fits a 3:2 view at the largest scale, with little empty space
        if (!best || score < best.score) { best = { spots, w, h, score }; }
    }
    return { w: best!.w, h: best!.h, score: best!.score, place(x, y) { blocks.forEach((b, i) => b.place(x + best!.spots[i][0], y + best!.spots[i][1])); } };
}

/** Shortest right-angled path on an 8 px raster, with a price on every turn and on running along another line. */
function route(edges: Edge[], out: Layout) {
    const cols = Math.ceil(out.width / STEP) + 1, rows = Math.ceil(out.height / STEP) + 1, size = cols * rows;
    const blocked = new Uint8Array(size), used = new Uint8Array(size);
    const mark = (r: Rect, pad: number) => {
        for (let y = Math.max(0, Math.ceil((r.y - pad) / STEP)); y <= Math.min(rows - 1, Math.floor((r.y + r.h + pad) / STEP)); y++) {
            for (let x = Math.max(0, Math.ceil((r.x - pad) / STEP)); x <= Math.min(cols - 1, Math.floor((r.x + r.w + pad) / STEP)); x++) { blocked[y * cols + x] = 1; }
        }
    };
    out.nodes.forEach(n => mark(n, 2));
    out.groups.forEach(g => mark({ x: g.x, y: g.y, w: textWidth(g.group.title, 15, true) + textWidth(g.group.detail ?? '', 13) + 56, h: 32 }, 0));

    interface Port { cell: number; dir: number; from: [number, number] }
    const at = (x: number, y: number) => Math.round(y / STEP) * cols + Math.round(x / STEP);
    const ports = (id: string): Port[] => {
        const n = out.nodes.find(p => p.node.id === id);
        const outside = STEP + 4;
        if (n) {
            const cx = Math.round((n.x + n.w / 2) / STEP) * STEP, iy = Math.round((n.y + CELL.icon / 2) / STEP) * STEP, half = CELL.icon / 2 + 6, mid = n.x + n.w / 2;
            return [
                { cell: at(cx, n.y - outside), dir: 0, from: [cx, n.y - 4] }, { cell: at(n.x + n.w + outside, iy), dir: 1, from: [mid + half, iy] },
                { cell: at(cx, n.y + n.h + outside), dir: 2, from: [cx, n.y + n.h] }, { cell: at(n.x - outside, iy), dir: 3, from: [mid - half, iy] }
            ];
        }
        const g = out.groups.find(p => p.group.id === id);
        if (!g) { return []; }
        const cx = Math.round((g.x + g.w / 2) / STEP) * STEP, cy = Math.round((g.y + g.h / 2) / STEP) * STEP;
        return [
            { cell: at(cx, g.y - outside), dir: 0, from: [cx, g.y] }, { cell: at(g.x + g.w + outside, cy), dir: 1, from: [g.x + g.w, cy] },
            { cell: at(cx, g.y + g.h + outside), dir: 2, from: [cx, g.y + g.h] }, { cell: at(g.x - outside, cy), dir: 3, from: [g.x, cy] }
        ];
    };
    const DX = [0, 1, 0, -1], DY = [-1, 0, 1, 0];
    // shortcut: above this much work lines are drawn straight, replace by a bundling router when big maps matter
    const straight = edges.length * size > 12_000_000;
    const best = new Float64Array(size * 4), came = new Int32Array(size * 4);
    const lineOwner = new Map<number, string>();

    for (const edge of edges) {
        const starts = ports(edge.from), ends = ports(edge.to);
        if (!starts.length || !ends.length) { continue; }
        const goal = new Map(ends.map(p => [p.cell, p]));
        const target = ends.map(p => [p.cell % cols, Math.floor(p.cell / cols)]);
        const guess = (cell: number) => Math.min(...target.map(([x, y]) => Math.abs(cell % cols - x) + Math.abs(Math.floor(cell / cols) - y)));
        let found = -1;
        if (!straight) {
            best.fill(Infinity); came.fill(-1);
            const heap = new Heap();
            for (const p of starts) { if (!blocked[p.cell]) { best[p.cell * 4 + p.dir] = 0; heap.push(guess(p.cell), p.cell * 4 + p.dir); } }
            for (let state = heap.pop(); state !== undefined; state = heap.pop()) {
                const cell = state >> 2, dir = state & 3, cost = best[state];
                const end = goal.get(cell);
                if (end && (dir + 2) % 4 === end.dir) { found = state; break; }
                for (let d = 0; d < 4; d++) {
                    if ((d + 2) % 4 === dir) { continue; }
                    const x = cell % cols + DX[d], y = Math.floor(cell / cols) + DY[d];
                    if (x < 0 || y < 0 || x >= cols || y >= rows) { continue; }
                    const to = y * cols + x, axis = 1 << (d & 1);
                    if (blocked[to]) { continue; }
                    const shared = used[to] & axis && lineOwner.get(to * 2 + (d & 1)) !== edge.to;
                    const c = cost + 1 + (d === dir ? 0 : 5) + (shared ? 8 : used[to] && !(used[to] & axis) ? 1 : 0);
                    if (c < best[to * 4 + d]) { best[to * 4 + d] = c; came[to * 4 + d] = state; heap.push(c + guess(to), to * 4 + d); }
                }
            }
        }
        if (found < 0) {
            const pairs = starts.flatMap(s => ends.map(e => ({ s, e, d: Math.hypot(s.from[0] - e.from[0], s.from[1] - e.from[1]) }))).sort((a, b) => a.d - b.d);
            out.edges.push({ edge, points: [pairs[0].s.from, pairs[0].e.from] });
            continue;
        }
        const cells: number[] = [];
        for (let s = found; s >= 0; s = came[s]) {
            cells.push(s >> 2);
            used[s >> 2] |= 1 << (s & 1);
            lineOwner.set((s >> 2) * 2 + (s & 1), edge.to);
        }
        cells.reverse();
        const start = starts.find(p => p.cell === cells[0])!, end = goal.get(cells[cells.length - 1])!;
        out.edges.push({ edge, points: simplify([start.from, ...cells.map((c): [number, number] => [c % cols * STEP, Math.floor(c / cols) * STEP]), end.from]) });
    }
}

function simplify(points: [number, number][]): [number, number][] {
    return points.filter((p, i) => {
        const a = points[i - 1], b = points[i + 1];
        return !a || !b || !(a[0] === p[0] && p[0] === b[0] || a[1] === p[1] && p[1] === b[1]);
    });
}

class Heap {
    private keys: number[] = [];
    private values: number[] = [];
    push(key: number, value: number) {
        let i = this.keys.length;
        while (i) {
            const up = (i - 1) >> 1;
            if (this.keys[up] <= key) { break; }
            this.keys[i] = this.keys[up]; this.values[i] = this.values[up]; i = up;
        }
        this.keys[i] = key; this.values[i] = value;
    }
    pop(): number | undefined {
        if (!this.keys.length) { return undefined; }
        const top = this.values[0], key = this.keys.pop()!, value = this.values.pop()!, n = this.keys.length;
        if (n) {
            let i = 0;
            for (;;) {
                let child = i * 2 + 1;
                if (child >= n) { break; }
                if (child + 1 < n && this.keys[child + 1] < this.keys[child]) { child++; }
                if (this.keys[child] >= key) { break; }
                this.keys[i] = this.keys[child]; this.values[i] = this.values[child]; i = child;
            }
            this.keys[i] = key; this.values[i] = value;
        }
        return top;
    }
}
