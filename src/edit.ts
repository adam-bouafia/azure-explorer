/** Puts the changes of a budget plan in the Terraform files, where the value is written out in the resource itself. */
import { Body, parseHcl } from './hcl';
import { Project } from './terraform';
import { Plan, Set } from './pricing/budget';

interface Edit { from: number; to: number; text: string }

/** Takes its line away too, when nothing else is on it. */
function without(src: string, from: number, to: number): Edit {
    const start = src.lastIndexOf('\n', from - 1) + 1, next = src.indexOf('\n', to), end = next < 0 ? src.length : next + 1;
    return /^\s*$/.test(src.slice(start, from)) && /^\s*((#|\/\/).*)?\s*$/.test(src.slice(to, end)) ? { from: start, to: end, text: '' } : { from, to, text: '' };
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

/** `texts` holds the files with changes. `manual` names what could not be filled in. */
export function edits(project: Project, plan: Plan, texts: Map<string, string>): { files: Map<string, Edit[]>; manual: string[] } {
    const files = new Map<string, Edit[]>(), manual: string[] = [];
    for (const change of plan.changes) {
        const r = project.resources.find(x => x.address === change.address)!, src = texts.get(r.file) ?? '';
        const block = parseHcl(src).blocks.find(b => b.type === 'resource' && b.labels[0] === r.type && b.labels[1] === r.name);
        // One module that is called twice is one piece of code: a change would reach both.
        const shared = project.resources.some(x => x !== r && x.file === r.file && x.line === r.line);
        const found = change.sets.map(s => block && !shared ? edit(src, block.body, s) : undefined);
        // All of a change or nothing: half of it can be a size that does not exist.
        if (found.every(e => e)) { files.set(r.file, [...files.get(r.file) ?? [], ...found.flat() as Edit[]]); }
        else { manual.push(r.address); }
    }
    return { files, manual };
}
