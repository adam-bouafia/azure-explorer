/** Puts the changes of a budget plan in the Terraform or Bicep files, where the value is written out in the resource itself. */
import { Body, Expr, parseHcl } from './hcl';
import { locateBicep } from './bicep';
import { Project, Resource } from './terraform';
import { changed, read, written } from './pricing/arm';
import { Plan, Set } from './pricing/budget';

interface Edit { from: number; to: number; text: string }

/** Takes its line away too, when nothing else is on it. */
function without(src: string, from: number, to: number): Edit {
    const start = src.lastIndexOf('\n', from - 1) + 1, next = src.indexOf('\n', to), end = next < 0 ? src.length : next + 1;
    return /^\s*$/.test(src.slice(start, from)) && /^\s*,?\s*((#|\/\/).*)?\s*$/.test(src.slice(to, end)) ? { from: start, to: end, text: '' } : { from, to, text: '' };
}

/** Undefined when the value comes from a variable or an expression: then it has to change there. */
function edit(src: string, resource: Body, { path, to }: Set): Edit[] | undefined {
    const parts = path.split('.'), key = parts.pop()!;
    let body: Body | undefined = resource;
    for (const part of parts) { body = body?.blocks.find(b => b.type === part)?.body; }
    if (!body) { return undefined; }
    const span = body.spans[key], blocks = body.blocks.filter(b => b.type === key || b.type === 'dynamic' && b.labels[0] === key);
    if (to === undefined) { return [...span ? [span] : [], ...blocks.map(b => b.span)].map(s => without(src, s.from, s.to)); }
    if (!span || !/^("[^"$%\\]*"|-?\d+(\.\d+)?|true|false)$/.test(src.slice(span.value, span.to))) { return undefined; }
    return [{ from: span.value, to: span.to, text: typeof to === 'string' ? JSON.stringify(to) : String(to) }];
}

/** Only a value that is written out: json('0.5') and 32 * 1024 are, a parameter is not. */
const fixed = (e: Expr): boolean => e.t === 'lit' || e.t === 'call' && e.fn === 'fn:json' && e.args.every(fixed) || e.t === 'bin' && fixed(e.a) && fixed(e.b);
const itemsOf = (e?: Expr) => e?.t === 'obj' ? e.items : [];
const inside = (e: Expr | undefined, path: string[]): Expr | undefined =>
    path.reduce((at: Expr | undefined, key) => at?.t === 'list' ? at.items[Number(key)] : itemsOf(at).find(([k]) => k.t === 'lit' && k.v === key)?.[1], e);

function bicepEdits(src: string, r: Resource, sets: Set[]): Edit[] | undefined {
    const next = changed(r.type.replace(/^azurerm_/, ''), r.instances[0], sets);
    if (!next) { return undefined; }
    const { out, spans } = locateBicep(src), pool = r.instances[0].arm!.head.startsWith('{'), cut = r.name.lastIndexOf('.');
    let body = out.resources.find(d => d.symbol === (pool ? r.name.slice(0, cut) : r.name))?.body;
    if (pool) {
        // A node pool that is written inside its cluster has no "properties" around it.
        const pools = inside(body, ['properties', 'agentPoolProfiles']);
        body = pools?.t === 'list' ? pools.items.find(p => { const name = inside(p, ['name']); return name?.t === 'lit' && name.v === r.name.slice(cut + 1); }) : undefined;
    }
    const paths = [...next.paths], edits = paths.map((path): Edit | undefined => {
        const to = read(next.body, path), keys = (pool ? path.replace(/^properties\./, '') : path).split('.'), key = keys.pop()!;
        const items = itemsOf(inside(body, keys)), at = items.findIndex(([k]) => k.t === 'lit' && k.v === key);
        if (!items.length) { return undefined; }
        const from = (i: number) => spans.get(items[i][0])!.from, end = (i: number) => spans.get(items[i][1])!.to;
        if (at >= 0 && to !== undefined) { return fixed(items[at][1]) ? { ...spans.get(items[at][1])!, text: written(to) } : undefined; }
        if (at >= 0) {
            const line = without(src, from(at), end(at));
            if (line.to > end(at)) { return line; }
            // On one line with others: the comma goes too. What stays before it decides which comma.
            const stays = items.slice(0, at).some(([k]) => k.t === 'lit' && read(next.body, path.replace(/[^.]+$/, k.v)) !== undefined);
            return { from: stays ? end(at - 1) : from(at), to: stays ? end(at) : from(at + 1), text: '' };
        }
        const last = from(items.length - 1), indent = src.slice(src.lastIndexOf('\n', last - 1) + 1, last);
        return { from: last, to: last, text: `${key}: ${written(to)}${/^\s*$/.test(indent) ? `\n${indent}` : ', '}` };
    });
    return edits.every(e => e) ? edits as Edit[] : undefined;
}

/** `texts` holds the files with changes. `manual` names what could not be filled in. */
export function edits(project: Project, plan: Plan, texts: Map<string, string>): { files: Map<string, Edit[]>; manual: string[] } {
    const files = new Map<string, Edit[]>(), manual: string[] = [];
    for (const change of plan.changes) {
        const r = project.resources.find(x => x.address === change.address)!, src = texts.get(r.file) ?? '';
        const terraform = project.language === 'terraform', block = !terraform ? undefined : parseHcl(src).blocks.find(b => b.type === 'resource' && b.labels[0] === r.type && b.labels[1] === r.name);
        // One module that is called twice is one piece of code: a change would reach both.
        const shared = project.resources.some(x => x !== r && x.file === r.file && x.line === r.line && x.name === r.name);
        const found = shared ? [undefined] : terraform ? change.sets.map(s => block && edit(src, block.body, s)) : [bicepEdits(src, r, change.sets)];
        // All of a change or nothing: half of it can be a size that does not exist.
        if (found.every(e => e)) { files.set(r.file, [...files.get(r.file) ?? [], ...found.flat() as Edit[]]); }
        else { manual.push(r.address); }
    }
    return { files, manual };
}
