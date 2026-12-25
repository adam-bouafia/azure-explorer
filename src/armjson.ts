/** Reads ARM templates: JSON with comments, whose texts may be "[expressions]". */
import { Expr } from './hcl';
import { Loop, Template, call, emptyTemplate, literal } from './template';

/** JSON with comments, trailing commas and texts that run over several lines. */
function parseJson(src: string): any {
    const clean = src.replace(/^\uFEFF/, '').replace(/"(?:\\[\s\S]|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, t => t[0] === '"' ? t.replace(/\r?\n/g, '\\n').replace(/\t/g, '\\t') : t.replace(/[^\n]/g, ' '))
        .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, t => t === ',' ? '' : t);
    return JSON.parse(clean);
}

const OPERATORS: Record<string, string> = { equals: '==', less: '<', lessorequals: '<=', greater: '>', greaterorequals: '>=' };

/** The language between "[" and "]". */
function expression(src: string): Expr {
    let i = 0;
    const space = () => { while (/\s/.test(src[i] ?? '')) { i++; } };
    const need = (c: string) => { space(); if (src[i] !== c) { throw new Error(`Expected "${c}" in [${src}]`); } i++; };
    const value = (): Expr => {
        space();
        const at = i;
        if (src[i] === "'") {
            let s = '';
            for (i++; i < src.length; i++) { if (src[i] !== "'") { s += src[i]; } else if (src[i + 1] === "'") { s += "'"; i++; } else { break; } }
            i++;
            return literal(s);
        }
        const num = /^-?\d+/.exec(src.slice(i));
        if (num) { i += num[0].length; return literal(Number(num[0])); }
        const name = /^[A-Za-z_][\w.]*/.exec(src.slice(i))?.[0];
        if (!name) { throw new Error(`Cannot read [${src}]`); }
        i += name.length;
        const args: Expr[] = [];
        need('(');
        for (space(); src[i] !== ')'; space()) { args.push(value()); space(); if (src[i] === ',') { i++; } else if (src[i] !== ')') { need(')'); } }
        i++;
        let e = known(name.toLowerCase(), args, src.slice(at, i));
        for (;;) {
            space();
            if (src[i] === '.') { i++; space(); const key = /^\w+/.exec(src.slice(i))?.[0] ?? ''; i += key.length; e = { t: 'get', on: e, key: literal(key) }; }
            else if (src[i] === '[') { i++; const key = value(); need(']'); e = { t: 'get', on: e, key }; }
            else { return e; }
        }
    };
    const e = value();
    space();
    if (i < src.length) { throw new Error(`Cannot read [${src}]`); }
    return e;
}

/** Functions that are operators, names or branches in disguise. */
function known(fn: string, args: Expr[], src: string): Expr {
    const text = (e?: Expr) => e?.t === 'lit' ? String(e.v) : '';
    const chain = (op: string) => args.reduce((a, b) => ({ t: 'bin', op, a, b }));
    if (OPERATORS[fn]) { return { t: 'bin', op: OPERATORS[fn], a: args[0], b: args[1] }; }
    switch (fn) {
        case 'if': return { t: 'if', c: args[0], a: args[1], b: args[2] };
        case 'and': return chain('&&');
        case 'or': return chain('||');
        case 'coalesce': return chain('??');
        case 'not': return { t: 'un', op: '!', a: args[0] };
        case 'true': case 'false': return literal(fn === 'true');
        case 'null': return literal(null);
        case 'lambda': return { t: 'lambda', params: args.slice(0, -1).map(a => `lambda:${text(a)}`), body: args[args.length - 1] };
        case 'lambdavariables': return { t: 'ref', name: `lambda:${text(args[0])}` };
        case 'copyindex': {
            const named = args[0]?.t === 'lit' && typeof args[0].v === 'string';
            const index: Expr = { t: 'ref', name: `copy:${named ? text(args[0]).toLowerCase() : ''}` }, offset = args[named ? 1 : 0];
            return offset ? { t: 'bin', op: '+', a: index, b: offset } : index;
        }
        case 'tryget': return args.slice(1).reduce((on, key) => ({ t: 'get', on, key, safe: true }), args[0]);
        default: return call(fn, args, src);
    }
}

/** A JSON value with its expressions read. "copy" lists become loops. */
function value(v: any): Expr {
    // Azure reads "[a]/[b]" as plain text, not as two expressions.
    if (typeof v === 'string') { return /^\[(?!\[)[\s\S]*\]$/.test(v) && !/\]\/\[/.test(v) ? expression(v.slice(1, -1)) : literal(v.replace(/^\[\[/, '[')); }
    if (Array.isArray(v)) { return { t: 'list', items: v.map(value) }; }
    if (!v || typeof v !== 'object') { return literal(v); }
    const items: [Expr, Expr][] = [];
    for (const [k, x] of Object.entries<any>(v)) {
        if (k === 'copy' && Array.isArray(x)) { x.forEach(c => items.push([literal(c.name), { t: 'for', ...copied(c), val: value(c.input), obj: false, group: false }])); }
        else { items.push([value(k), value(x)]); }
    }
    return { t: 'obj', items };
}
const range = (count: any): Expr => call('range', [literal(0), value(count)], 'copy');
const copied = (c: any) => ({ v: `copy:${String(c.name).toLowerCase()}`, in: range(c.count) });

export function parseArm(src: string, file: string): Template {
    // JSON keeps no line numbers: the n-th resource of a type is the n-th place that names the type.
    const places = new Map<string, number[]>();
    src.split('\n').forEach((text, i) => { const type = /"type"\s*:\s*"([^"]+)"/i.exec(text)?.[1]; if (type) { places.set(type, [...places.get(type) ?? [], i + 1]); } });
    return template(parseJson(src), file, type => places.get(type)?.shift() ?? 1);
}

function template(json: any, file: string, line: (type: string) => number): Template {
    const out = emptyTemplate(file);
    for (const [k, p] of Object.entries<any>(json.parameters ?? {})) { out.params.set(k, { fallback: 'defaultValue' in p ? value(p.defaultValue) : undefined, nullable: p.nullable === true || json.definitions?.[String(p.$ref ?? '').replace('#/definitions/', '')]?.nullable === true }); }
    const vars = value(json.variables ?? {});
    if (vars.t === 'obj') { for (const [k, e] of vars.items) { if (k.t === 'lit') { out.vars.set(String(k.v), e); } } }
    for (const [k, o] of Object.entries<any>(json.outputs ?? {})) { if ('value' in o) { out.outputs.set(k, value(o.value)); } else if (o.copy) { out.outputs.set(k, { t: 'for', ...copied({ name: '', ...o.copy }), val: value(o.copy.input), obj: false, group: false }); } }
    for (const space of json.functions ?? []) {
        for (const [k, f] of Object.entries<any>(space.members ?? {})) { out.functions.set(`${space.namespace}.${k}`.toLowerCase(), { params: (f.parameters ?? []).map((p: any) => p.name), body: value(f.output?.value ?? null) }); }
    }
    const add = (r: any, symbol?: string, parent?: { type: string; name: any; loop?: Loop; condition?: Expr }) => {
        const at = line(r.type);
        const type = parent && !r.type.includes('.') ? `${parent.type}/${r.type}` : r.type;
        const nested = parent && type !== r.type;
        const { copy, condition, resources, type: _t, apiVersion: _a, existing, name, ...rest } = r;
        const loop: Loop | undefined = copy ? { over: range(copy.count), index: `copy:${String(copy.name).toLowerCase()}` } : parent?.loop;
        const when = condition === undefined ? parent?.condition : value(condition);
        const fullName: Expr = nested ? { t: 'tpl', parts: [value(parent.name), '/', value(name)], src: `${name}` } : value(name);
        const body = value(rest) as Extract<Expr, { t: 'obj' }>;
        body.items.unshift([literal('name'), fullName]);
        const declared = { symbol: symbol ?? '', line: at, condition: when, loop, body };
        if (/^Microsoft\.Resources\/deployments$/i.test(type) && !existing) {
            const p = r.properties ?? {};
            const outer = p.expressionEvaluationOptions?.scope?.toLowerCase() !== 'inner';
            const params = value(Object.fromEntries(Object.entries<any>(p.parameters ?? {}).map(([k, v]) => [k, v?.value ?? null])));
            body.items = body.items.filter(([k]) => k.t === 'lit' && k.v !== 'properties');
            body.items.push([literal('params'), params]);
            out.modules.push({ ...declared, source: p.templateLink?.uri ?? p.templateLink?.relativePath ?? p.templateLink?.id ?? '', outer, template: p.template && template(p.template, file, line) });
        } else {
            out.resources.push({ ...declared, type, existing: existing === true });
        }
        (Array.isArray(resources) ? resources : []).forEach((child: any) => add(child, undefined, { type, name: nested ? `${parent.name}/${name}` : name, loop, condition: when }));
    };
    if (Array.isArray(json.resources)) { json.resources.forEach((r: any) => add(r)); }
    else { Object.entries<any>(json.resources ?? {}).forEach(([symbol, r]) => add(r, symbol)); }
    return out;
}

/** The values in an ARM parameter file. Key Vault references have no value here. */
export const parseArmParams = (src: string): [string, any][] => Object.entries<any>(parseJson(src).parameters ?? {}).filter(([, p]) => p && 'value' in p).map(([k, p]) => [k, p.value]);
