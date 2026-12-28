/** Puts the changes of a budget plan in the code: in the resource, or in the variable, parameter or module call its size comes from. */
import { Body, Expr, Place, evaluate, spans } from './hcl';
import { itemOf } from './template';
import { Attrs, Instance, Project, Resource } from './terraform';
import { readCode, withTexts } from './source';
import { agrees, changed, read, written } from './pricing/arm';
import { Change, Set, apply } from './pricing/budget';

interface Edit { file: string; from: number; to: number; text: string }
/** One change of the plan with everything it needs in the files. */
interface Step { change: Change; edits: Edit[] }

/** Takes its line away too, when nothing else is on it. */
function without(file: string, from: number, to: number): Edit {
    const src = readCode(file), start = src.lastIndexOf('\n', from - 1) + 1, next = src.indexOf('\n', to), end = next < 0 ? src.length : next + 1;
    return /^\s*$/.test(src.slice(start, from)) && /^\s*,?\s*((#|\/\/).*)?\s*$/.test(src.slice(to, end)) ? { file, from: start, to: end, text: '' } : { file, from, to, text: '' };
}

/** Goes along variables, parameters, module calls and conditions to where a value is written. */
function follow(p: Place | undefined, depth = 0): Place | undefined {
    if (!p || depth > 30) { return undefined; }
    const { e } = p;
    if (e.t === 'ref') { return follow(p.look(e.name), depth + 1); }
    if (e.t === 'if') { const c = evaluate(e.c, p.scope); return typeof c === 'boolean' ? follow({ ...p, e: c ? e.a : e.b }, depth + 1) : undefined; }
    if (e.t !== 'get') { return p; }
    const key = String(evaluate(e.key, p.scope)), named = e.on.t === 'ref' ? p.look(`${e.on.name}.${key}`) : undefined;
    return follow(named ?? inside(follow({ ...p, e: e.on }, depth + 1), key), depth + 1);
}
/** An item of an object or a list, wherever that object is written. */
function inside(p: Place | undefined, key: string): Place | undefined {
    const at = follow(p), e = at?.e.t === 'list' ? at.e.items[Number(key)] : itemOf(at?.e, key);
    return e && { ...at!, e };
}

/** Only a value that is written out: json('0.5') and 32 * 1024 are, a sum with a parameter is not. */
const fixed = (e: Expr): boolean => e.t === 'lit' || e.t === 'call' && e.fn === 'fn:json' && e.args.every(fixed) || e.t === 'bin' && fixed(e.a) && fixed(e.b);
const isBicep = (file: string) => /\.bicep(param)?$/.test(file);

/** Undefined when the code works the value out: then nothing there says what to change. */
function replace(p: Place | undefined, to: any): Edit | undefined {
    let at = follow(p);
    // cpu: json(cpuCores) gets its number from a text.
    if (at?.e.t === 'call' && at.e.fn === 'fn:json' && !fixed(at.e)) { at = follow({ ...at, e: at.e.args[0] }); to = String(to); }
    const span = at && spans.get(at.e);
    if (!span || !fixed(at!.e)) { return undefined; }
    const value = at!.e.t === 'lit' && typeof at!.e.v === 'string' ? String(to) : to;
    return { file: at!.file, ...span, text: isBicep(at!.file) ? written(value) : JSON.stringify(value) };
}

function terraformEdits(code: Place<Body>, sets: Set[]): (Edit | undefined)[] {
    return sets.flatMap(({ path, to }) => {
        const parts = path.split('.'), key = parts.pop()!;
        let body: Body | undefined = code.e;
        for (const part of parts) { body = body?.blocks.find(b => b.type === part)?.body; }
        if (!body) { return [undefined]; }
        const span = body.spans[key], blocks = body.blocks.filter(b => b.type === key || b.type === 'dynamic' && b.labels[0] === key);
        if (to === undefined) { return [...span ? [span] : [], ...blocks.map(b => b.span)].map(s => without(code.file, s.from, s.to)); }
        return [span && replace({ ...code, e: body.attrs[key] }, to)];
    });
}

function bicepEdits(r: Resource, code: Place, sets: Set[]): (Edit | undefined)[] {
    const next = changed(r.type.replace(/^azurerm_/, ''), r.instances[0], sets);
    if (!next) { return [undefined]; }
    const pool = r.instances[0].arm!.head.startsWith('{');
    let top: Place | undefined = code;
    if (pool) {
        // A node pool that is written inside its cluster has no "properties" around it.
        const pools = follow(inside(inside(code, 'properties'), 'agentPoolProfiles')), name = (p: Place | undefined) => p && evaluate(p.e, p.scope);
        const own = pools?.e.t === 'list' ? pools.e.items.find(e => name(inside({ ...pools, e }, 'name')) === r.name.slice(r.name.lastIndexOf('.') + 1)) : undefined;
        top = own && { ...pools!, e: own };
    }
    return [...next.paths].map(path => {
        const to = read(next.body, path), keys = (pool ? path.replace(/^properties\./, '') : path).split('.'), key = keys.pop()!;
        const parent = follow(keys.reduce(inside, top)), own = inside(parent, key);
        if (own && to !== undefined) { return replace(own, to); }
        if (parent?.e.t !== 'obj' || !parent.e.items.length || !isBicep(parent.file)) { return undefined; }
        const { file, e: { items } } = parent, src = readCode(file);
        const from = (i: number) => spans.get(items[i][0])!.from, end = (i: number) => spans.get(items[i][1])!.to;
        if (own) {
            const at = items.findIndex(([, e]) => e === own.e), line = without(file, from(at), end(at));
            if (line.to > end(at)) { return line; }
            // On one line with others: the comma goes too. What stays before it decides which comma.
            const stays = items.slice(0, at).some(([k]) => k.t === 'lit' && read(next.body, path.replace(/[^.]+$/, k.v)) !== undefined);
            return { file, from: stays ? end(at - 1) : from(at), to: stays || at === items.length - 1 ? end(at) : from(at + 1), text: '' };
        }
        const last = from(items.length - 1), indent = src.slice(src.lastIndexOf('\n', last - 1) + 1, last);
        return { file, from: last, to: last, text: `${key}: ${written(to)}${/^\s*$/.test(indent) ? `\n${indent}` : ', '}` };
    });
}

const equal = (a: Edit, b: Edit) => a.file === b.file && a.from === b.from && a.to === b.to && a.text === b.text;
const overlap = (a: Edit, b: Edit) => a.file === b.file && a.from < b.to && b.from < a.to && !equal(a, b);
/** Also when two resources share their code and want something else added at one place. */
const clash = (a: Edit, b: Edit) => overlap(a, b) || a.file === b.file && a.from === b.from && a.to === b.to && !equal(a, b);
/** Two resources with their size from one variable need one edit. */
const unique = (steps: Step[]) => steps.flatMap(s => s.edits).filter((e, i, all) => all.findIndex(x => equal(x, e)) === i);

function textsWith(steps: Step[]): Map<string, string> {
    const texts = new Map<string, string>();
    for (const e of unique(steps).sort((a, b) => b.from - a.from || b.to - a.to)) { const text = texts.get(e.file) ?? readCode(e.file); texts.set(e.file, text.slice(0, e.from) + e.text + text.slice(e.to)); }
    return texts;
}

/** The text of each value, because "2" and 2 are the same size. */
const plain = (v: any) => JSON.stringify(v, (_, x) => x === undefined || typeof x === 'object' ? x : String(x));
type Also = { address: string; what: string };

/** Reads the project as it would be after these steps. `wrong`: a size is not what the plan wants, or a rule in the code refuses it. */
function attempt(project: Project, load: () => Project, steps: Step[]): { wrong: boolean; also: Also[] } {
    const after = withTexts(textsWith(steps), () => { const p = load(); return { p, refused: p.refused().length }; }), next = new Map(after.p.resources.map(r => [r.address, r]));
    let wrong = after.p.problems.length > project.problems.length || after.refused > project.refused().length;
    const also: Also[] = [];
    for (const r of project.resources) {
        const got = next.get(r.address), sets = steps.find(s => s.change.address === r.address)?.change.sets ?? [];
        next.delete(r.address);
        if (got?.instances.length !== r.instances.length) { also.push({ address: r.address, what: 'how many there are' }); continue; }
        const keys = r.instances.flatMap((i, n) => {
            const now = got.instances[n].attrs, wanted: Attrs = { ...apply(i.attrs, sets), ...(sets.length && i.arm ? changed(r.type.replace(/^azurerm_/, ''), i as Instance, sets)?.attrs : {}) };
            wrong ||= !agrees(now, wanted, sets);
            return Object.keys({ ...i.attrs, ...now }).filter(k => plain(now[k]) !== plain(i.attrs[k]) && plain(now[k]) !== plain(wanted[k]));
        });
        if (keys.length) { also.push({ address: r.address, what: [...new Set(keys)].join(', ') }); }
    }
    return { wrong, also: [...also, ...[...next.keys()].map(address => ({ address, what: 'new' }))] };
}

interface Filled {
    /** By full path: the text the edits belong to. */
    files: Map<string, { text: string; edits: Edit[] }>;
    /** Changes that are not in the edits. */
    manual: { address: string; why: string }[];
    /** What would change besides the plan, because it uses the same variable or module, and the changes that cause it. */
    also: Also[]; sharing: string[];
}

/** `load` reads the project from its files; it runs again on the edited code to see that every size is right and nothing else changes unnoticed. */
export function edits(load: () => Project, changes: Change[]): Filled {
    const project = load(), manual: Filled['manual'] = [];
    let steps: Step[] = [];
    for (const change of changes.filter(c => c.sets.length)) {
        const r = project.resources.find(x => x.address === change.address), { code } = r ?? {};
        const found = !code ? [undefined] : project.language === 'terraform' ? terraformEdits(code as Place<Body>, change.sets) : bicepEdits(r!, code as Place, change.sets);
        const step = { change, edits: found as Edit[] };
        // All of a change or nothing: half of it can be a size that does not exist.
        if (!found.every(e => e)) { manual.push({ address: change.address, why: 'the code works its size out' }); }
        else if (step.edits.some(a => step.edits.some(b => overlap(a, b)) || steps.some(s => s.edits.some(b => clash(a, b))))) { manual.push({ address: change.address, why: 'another resource needs another size from the same place' }); }
        else { steps.push(step); }
    }
    let result = attempt(project, load, steps);
    if (result.wrong) {
        const good = steps.filter(s => !attempt(project, load, [s]).wrong), rest = attempt(project, load, good);
        const kept = rest.wrong ? [] : good;
        manual.push(...steps.filter(s => !kept.includes(s)).map(s => ({ address: s.change.address, why: 'the code does not allow the new size' })));
        steps = kept;
        result = rest.wrong ? { wrong: false, also: [] } : rest;
    }
    const sharing = !result.also.length ? [] : steps.filter(s => attempt(project, load, [s]).also.some(a => result.also.some(b => a.address === b.address))).map(s => s.change.address);
    const files: Filled['files'] = new Map();
    for (const e of unique(steps)) { files.set(e.file, { text: readCode(e.file), edits: [...files.get(e.file)?.edits ?? [], e] }); }
    return { files, manual, also: result.also, sharing };
}
