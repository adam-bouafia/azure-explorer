/**
 * A small HCL2 reader: tokens -> blocks and expressions -> values.
 * What cannot be known before `terraform apply` becomes an Unknown that remembers its source text.
 */

export class Unknown {
    /** `partial` is the text with the parts that are known filled in, so that two names built the same way stay comparable. */
    constructor(public readonly source: string, private readonly partial?: string) {}
    get text(): string { return this.partial ?? `{${this.source}}`; }
    toString(): string { return this.source; }
}
export const isKnown = (v: unknown): boolean => v !== undefined && v !== null && !(v instanceof Unknown);

export type Expr =
    | { t: 'lit'; v: any }
    | { t: 'tpl'; parts: (string | Expr)[]; src: string }
    | { t: 'list'; items: Expr[] }
    | { t: 'obj'; items: [Expr, Expr][] }
    | { t: 'ref'; name: string }
    | { t: 'get'; on: Expr; key: Expr; safe?: boolean }
    | { t: 'splat'; on: Expr; rest: string[] }
    | { t: 'call'; fn: string; args: Expr[]; spread: boolean; src: string }
    | { t: 'un'; op: string; a: Expr }
    | { t: 'bin'; op: string; a: Expr; b: Expr }
    | { t: 'if'; c: Expr; a: Expr; b: Expr }
    | { t: 'for'; k?: string; v: string; in: Expr; key?: Expr; val: Expr; cond?: Expr; obj: boolean; group: boolean }
    | { t: 'lambda'; params: string[]; body: Expr }
    | { t: 'raw'; src: string };

/** Where something is in the source. */
export interface Span { from: number; to: number }
/** Where each expression is in its file. */
export const spans = new WeakMap<Expr, Span>();
/** Code, and what the names in it stand for. */
export interface Place<T = Expr> {
    e: T; file: string; scope: Scope;
    /** Where the value of var.x, local.x or a Bicep name is written, for as far as that is known. */
    look: (name: string) => Place | undefined;
}
export interface Block { type: string; labels: string[]; line: number; body: Body; span: Span }
export interface Body { attrs: Record<string, Expr>; blocks: Block[]; /** `value` is where the part after the = starts. */ spans: Record<string, Span & { value: number }> }

interface Token { k: 'id' | 'num' | 'str' | 'op' | 'nl' | 'eof'; s: string; parts?: (string | Expr)[]; line: number; at: number; end: number }

const OPS = ['...', '&&', '||', '==', '!=', '<=', '>=', '=>'];
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' };

function tokenize(src: string, firstLine = 1): Token[] {
    const out: Token[] = [];
    let i = 0;
    let line = firstLine;
    const push = (k: Token['k'], s: string, at: number, parts?: Token['parts'], l = line) => out.push({ k, s, parts, line: l, at, end: i });

    while (i < src.length) {
        const c = src[i];
        const at = i;
        if (c === '\n') { i++; push('nl', '\n', at); line++; continue; }
        if (/\s/.test(c) || c === '\uFEFF') { i++; continue; }
        if (c === '#' || (c === '/' && src[i + 1] === '/')) { while (i < src.length && src[i] !== '\n') { i++; } continue; }
        if (c === '/' && src[i + 1] === '*') {
            const close = src.indexOf('*/', i + 2);
            const stop = close < 0 ? src.length : close + 2;
            line += src.slice(i, stop).split('\n').length - 1;
            i = stop;
            continue;
        }
        if (c === '"') {
            const start = line;
            const end = closeQuote(src, i);
            const parts = template(src.slice(i + 1, end), line, true);
            line += src.slice(i, end).split('\n').length - 1;
            i = end + 1;
            push('str', src.slice(at, i), at, parts, start);
            continue;
        }
        const heredoc = c === '<' && /^<<(-?)([A-Za-z_][\w-]*)[^\S\n]*\r?\n/.exec(src.slice(i, i + 200));
        if (heredoc) {
            const start = line;
            const bodyAt = i + heredoc[0].length;
            const close = new RegExp(`^[^\\S\\n]*${heredoc[2]}[^\\S\\n]*\\r?$`, 'm').exec(src.slice(bodyAt));
            const bodyEnd = close ? bodyAt + close.index : src.length;
            let text = src.slice(bodyAt, bodyEnd);
            if (heredoc[1]) {
                const indents = text.split('\n').filter(l => l.trim()).map(l => /^[ \t]*/.exec(l)![0].length);
                const cut = Math.min(...indents, Infinity);
                if (Number.isFinite(cut)) { text = text.split('\n').map(l => l.slice(cut)).join('\n'); }
            }
            i = close ? bodyEnd + close[0].length : src.length;
            line += src.slice(at, i).split('\n').length - 1;
            push('str', src.slice(at, i), at, template(text, start + 1, false), start);
            continue;
        }
        const num = /^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i, i + 40));
        if (num) { i += num[0].length; push('num', num[0], at); continue; }
        const id = /^[\p{L}_][\p{L}\p{N}_-]*/u.exec(src.slice(i, i + 256));
        if (id) { i += id[0].length; push('id', id[0], at); continue; }
        const op = OPS.find(o => src.startsWith(o, i)) ?? c;
        i += op.length;
        push('op', op, at);
    }
    out.push({ k: 'eof', s: '', line, at: src.length, end: src.length });
    return out;
}

/** Index of the quote that closes the string opened at `i`, stepping over ${ ... } with nested strings. */
function closeQuote(src: string, i: number): number {
    for (let j = i + 1; j < src.length; j++) {
        if (src[j] === '\\') { j++; continue; }
        if (src[j] === '"') { return j; }
        if ((src[j] === '$' || src[j] === '%') && src[j + 1] === '{' && src[j - 1] !== src[j]) { j = closeBrace(src, j + 1); }
    }
    throw new Error('Unterminated string');
}

function closeBrace(src: string, i: number): number {
    let depth = 0;
    for (let j = i; j < src.length; j++) {
        if (src[j] === '"') { j = closeQuote(src, j); continue; }
        if (src[j] === '{') { depth++; }
        if (src[j] === '}' && --depth === 0) { return j; }
    }
    throw new Error('Unterminated ${');
}

function template(text: string, line: number, escapes: boolean): (string | Expr)[] {
    const parts: (string | Expr)[] = [];
    let buf = '';
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (escapes && c === '\\') {
            const n = text[++i];
            if (n === 'u') { buf += String.fromCharCode(parseInt(text.slice(i + 1, i + 5), 16)); i += 4; }
            else { buf += ESCAPES[n] ?? n; }
        } else if ((c === '$' || c === '%') && text[i + 1] === c && text[i + 2] === '{') {
            buf += c + '{';
            i += 2;
        } else if ((c === '$' || c === '%') && text[i + 1] === '{') {
            const end = closeBrace(text, i + 1);
            const inner = text.slice(i + 2, end).replace(/^~|~$/g, '');
            if (buf) { parts.push(buf); buf = ''; }
            // shortcut: %{ if } / %{ for } directives stay unknown; evaluate them if a real config needs one.
            parts.push(c === '$' ? new Parser(inner, line).only() : { t: 'raw', src: text.slice(i, end + 1) });
            i = end;
        } else { buf += c; }
    }
    if (buf || !parts.length) { parts.push(buf); }
    return parts;
}

const PRECEDENCE: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '>': 4, '<=': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 };

class Parser {
    private toks: Token[];
    private p = 0;
    private spread = false;
    /** Inside ( ) and [ ] a line break does not end an expression; inside { } it does. */
    private loose = false;
    constructor(private src: string, line = 1) { this.toks = tokenize(src, line); }

    private get cur(): Token { return this.toks[this.p]; }
    private is(s: string): boolean { return (this.cur.k === 'op' || this.cur.k === 'id') && this.cur.s === s; }
    private skip(): void { while (this.cur.k === 'nl') { this.p++; } }
    private take(s: string): boolean { if (this.is(s)) { this.p++; return true; } return false; }
    private need(s: string): void { if (!this.take(s)) { this.fail(`expected "${s}"`); } }
    private fail(why: string): never { throw new Error(`Line ${this.cur.line}: ${why}, found ${this.cur.k === 'eof' ? 'the end of the file' : this.cur.k === 'nl' ? 'the end of the line' : `"${this.cur.s}"`}`); }

    only(): Expr { this.skip(); const e = this.expr(); this.skip(); if (this.cur.k !== 'eof') { this.fail('unexpected text'); } return e; }

    body(end: 'eof' | '}', opened?: Token): Body {
        const body: Body = { attrs: {}, blocks: [], spans: {} };
        const until = () => this.toks[this.p - 1].end;
        for (;;) {
            this.skip();
            if (end === '}' ? this.take('}') : this.cur.k === 'eof') { return body; }
            if (opened && this.cur.k === 'eof') { throw new Error(`Line ${opened.line}: the "${opened.s}" block that starts here is never closed`); }
            const name = this.cur;
            if (name.k !== 'id' && name.k !== 'str') { this.fail('expected a name'); }
            this.p++;
            if (this.take('=')) {
                const value = this.cur.at;
                body.attrs[text(name)] = this.expr();
                body.spans[text(name)] = { from: name.at, to: until(), value };
                continue;
            }
            const labels: string[] = [];
            while (this.cur.k === 'str' || this.cur.k === 'id') { labels.push(text(this.cur)); this.p++; }
            this.need('{');
            const inner = this.body('}', name);
            body.blocks.push({ type: name.s, labels, line: name.line, body: inner, span: { from: name.at, to: until() } });
        }
    }

    expr(): Expr {
        const from = this.cur.at, e = this.choice();
        let last = this.p - 1;
        while (this.toks[last].k === 'nl') { last--; }
        spans.set(e, { from, to: this.toks[last].end });
        return e;
    }

    private choice(): Expr {
        const c = this.binary(0);
        const save = this.p;
        this.skip();
        if (!this.take('?')) { this.p = save; return c; }
        this.skip(); const a = this.expr();
        this.skip(); this.need(':');
        this.skip(); const b = this.expr();
        return { t: 'if', c, a, b };
    }

    private binary(min: number): Expr {
        let a = this.unary();
        for (;;) {
            if (this.loose) { this.skip(); }
            const op = this.cur;
            const prec = op.k === 'op' ? PRECEDENCE[op.s] : undefined;
            if (!prec || prec <= min) { return a; }
            this.p++; this.skip();
            a = { t: 'bin', op: op.s, a, b: this.binary(prec) };
        }
    }

    private unary(): Expr {
        for (const op of ['!', '-']) { if (this.take(op)) { return { t: 'un', op, a: this.unary() }; } }
        return this.postfix(this.primary());
    }

    private postfix(e: Expr): Expr {
        for (;;) {
            if (this.is('.') && this.toks[this.p + 1].k !== 'nl') {
                this.p++;
                const t = this.cur; this.p++;
                if (t.s === '*') { e = { t: 'splat', on: e, rest: this.path() }; }
                else if (t.k === 'id') { e = { t: 'get', on: e, key: { t: 'lit', v: t.s } }; }
                else if (t.k === 'num') { for (const n of t.s.split('.')) { e = { t: 'get', on: e, key: { t: 'lit', v: Number(n) } }; } }
                else { this.fail('expected an attribute name'); }
            } else if (this.take('[')) {
                this.skip();
                if (this.take('*')) { this.need(']'); e = { t: 'splat', on: e, rest: this.path() }; continue; }
                const key = this.expr(); this.skip(); this.need(']');
                e = { t: 'get', on: e, key };
            } else { return e; }
        }
    }

    private path(): string[] {
        const rest: string[] = [];
        while (this.is('.') && this.toks[this.p + 1].k === 'id') { rest.push(this.toks[this.p + 1].s); this.p += 2; }
        return rest;
    }

    private primary(): Expr {
        const t = this.cur;
        this.p++;
        if (t.k === 'num') { return { t: 'lit', v: Number(t.s) }; }
        if (t.k === 'str') {
            const parts = t.parts!;
            if (parts.length === 1) { return typeof parts[0] === 'string' ? { t: 'lit', v: parts[0] } : parts[0]; }
            return { t: 'tpl', parts, src: t.s.replace(/^"|"$/g, '') };
        }
        if (t.k === 'id') {
            if (t.s === 'true' || t.s === 'false') { return { t: 'lit', v: t.s === 'true' }; }
            if (t.s === 'null') { return { t: 'lit', v: null }; }
            if (this.is('(')) { return this.call(t); }
            return { t: 'ref', name: t.s };
        }
        if (t.s === '(') { return this.wrapped(true, () => { this.skip(); const e = this.expr(); this.skip(); this.need(')'); return e; }); }
        if (t.s === '[' || t.s === '{') {
            this.skip();
            if (this.is('for') && this.toks[this.p + 1].k === 'id') { return this.wrapped(true, () => this.forExpr(t.s === '{')); }
            return this.wrapped(t.s === '[', () => t.s === '[' ? { t: 'list', items: this.items(']') } as Expr : this.object());
        }
        this.p--;
        return this.fail('expected a value');
    }

    private wrapped<T>(loose: boolean, parse: () => T): T {
        const before = this.loose;
        this.loose = loose;
        try { return parse(); } finally { this.loose = before; }
    }

    private call(name: Token): Expr {
        this.need('(');
        const args = this.wrapped(true, () => this.items(')'));
        const spread = this.spread;
        return { t: 'call', fn: name.s, args, spread, src: this.src.slice(name.at, this.toks[this.p - 1].end) };
    }

    private items(close: string): Expr[] {
        const items: Expr[] = [];
        this.spread = false;
        for (;;) {
            this.skip();
            if (this.take(close)) { return items; }
            items.push(this.expr());
            this.skip();
            if (this.take('...')) { this.spread = true; this.skip(); this.need(close); return items; }
            if (!this.take(',')) { this.skip(); this.need(close); return items; }
        }
    }

    private object(): Expr {
        const items: [Expr, Expr][] = [];
        for (;;) {
            this.skip();
            if (this.take('}')) { return { t: 'obj', items }; }
            const bare = this.cur.k === 'id' && ['=', ':'].includes(this.toks[this.p + 1].s);
            const key: Expr = bare ? { t: 'lit', v: this.cur.s } : this.expr();
            if (bare) { this.p++; }
            this.skip();
            if (!this.take('=')) { this.need(':'); }
            this.skip();
            items.push([key, this.expr()]);
            this.take(',');
        }
    }

    private forExpr(obj: boolean): Expr {
        this.need('for');
        let v = this.cur.s; this.p++;
        let k: string | undefined;
        if (this.take(',')) { k = v; v = this.cur.s; this.p++; }
        this.need('in');
        const src = this.expr(); this.skip(); this.need(':'); this.skip();
        let val = this.expr(); this.skip();
        let key: Expr | undefined;
        let group = false;
        if (obj) { key = val; this.need('=>'); this.skip(); val = this.expr(); this.skip(); group = this.take('...'); this.skip(); }
        const cond = this.take('if') ? this.expr() : undefined;
        this.skip(); this.need(obj ? '}' : ']');
        return { t: 'for', k, v, in: src, key, val, cond, obj, group };
    }
}

const text = (t: Token): string => t.k === 'str' ? (t.parts ?? []).filter(p => typeof p === 'string').join('') : t.s;

export const parseHcl = (src: string): Body => new Parser(src).body('eof');
/** One value. JSON is written the same way, so this finds places in a JSON file too. */
export const parseValue = (src: string): Expr => new Parser(src).only();

/** Looks a root name up ("var", "local", "azurerm_subnet", "each" ...). Returns undefined when it does not exist. */
export type Scope = (name: string) => any;

/** Values that compute their attributes on demand (resources, modules, var, local). */
export abstract class Lazy {
    abstract get(key: string | number): any;
}

export function evaluate(e: Expr, scope: Scope): any {
    const unknown = () => new Unknown(show(e));
    const or = (v: any) => v === undefined ? unknown() : v;
    switch (e.t) {
        case 'lit': return e.v;
        case 'raw': return unknown();
        case 'ref': return or(scope(e.name));
        case 'list': return e.items.map(i => evaluate(i, scope));
        case 'obj': {
            const out: Record<string, any> = {};
            for (const [k, v] of e.items) { out[String(evaluate(k, scope))] = evaluate(v, scope); }
            return out;
        }
        case 'tpl': {
            const vals = e.parts.map(p => typeof p === 'string' ? p : evaluate(p, scope));
            return vals.every(v => isKnown(v) && typeof v !== 'object') ? vals.join('') : new Unknown(e.src, vals.map(textOf).join(''));
        }
        case 'get': {
            const on = evaluate(e.on, scope);
            const key = evaluate(e.key, scope);
            if (e.safe && (on === null || on === undefined)) { return null; }
            if (key instanceof Unknown || !isKnown(on)) { return unknown(); }
            const found = on instanceof Lazy ? on.get(key) : member(on, key);
            return e.safe ? found ?? null : or(found);
        }
        case 'splat': {
            const on = evaluate(e.on, scope);
            if (on instanceof Unknown) { return unknown(); }
            const items = Array.isArray(on) ? on : on === null ? [] : [on];
            return items.map(i => e.rest.reduce((v: any, k) => or(v instanceof Lazy ? v.get(k) : isKnown(v) ? member(v, k) : undefined), i));
        }
        case 'un': {
            const a = evaluate(e.a, scope);
            return !isKnown(a) ? unknown() : e.op === '!' ? !a : -a;
        }
        case 'bin': {
            const a = evaluate(e.a, scope);
            if (e.op === '&&' && a === false) { return false; }
            if (e.op === '||' && a === true) { return true; }
            if (e.op === '??' && !(a instanceof Unknown) && a !== null && a !== undefined) { return a; }
            const b = evaluate(e.b, scope);
            if (e.op === '??' && !(a instanceof Unknown)) { return b; }
            if (a instanceof Unknown || b instanceof Unknown) { return unknown(); }
            switch (e.op) {
                case '==': return JSON.stringify(a) === JSON.stringify(b);
                case '!=': return JSON.stringify(a) !== JSON.stringify(b);
                case '=~': return String(a).toLowerCase() === String(b).toLowerCase();
                case '!~': return String(a).toLowerCase() !== String(b).toLowerCase();
                case '&&': return a && b;
                case '||': return a || b;
                case '+': return Number(a) + Number(b);
                case '-': return a - b;
                case '*': return a * b;
                case '/': return a / b;
                case '%': return a % b;
                case '<': return Number(a) < Number(b);
                case '>': return Number(a) > Number(b);
                case '<=': return Number(a) <= Number(b);
                default: return Number(a) >= Number(b);
            }
        }
        case 'if': {
            const c = evaluate(e.c, scope);
            if (isKnown(c)) { return evaluate(c === true || c === 'true' ? e.a : e.b, scope); }
            // Either way the same answer: then the condition does not matter.
            const a = evaluate(e.a, scope);
            return isKnown(a) && typeof a !== 'object' && a === evaluate(e.b, scope) ? a : unknown();
        }
        case 'for': {
            const src = evaluate(e.in, scope);
            if (!isKnown(src) || typeof src !== 'object' || src instanceof Lazy) { return unknown(); }
            const list: any[] = [];
            const map: Record<string, any> = {};
            for (const [k, v] of entries(src)) {
                const inner: Scope = n => n === e.v ? v : n === e.k ? k : scope(n);
                if (e.cond) {
                    const keep = evaluate(e.cond, inner);
                    if (!isKnown(keep)) { return unknown(); }
                    if (!keep) { continue; }
                }
                const val = evaluate(e.val, inner);
                if (!e.obj) { list.push(val); continue; }
                const key = evaluate(e.key!, inner);
                if (!isKnown(key)) { return unknown(); }
                if (e.group) { (map[key] ??= []).push(val); } else { map[key] = val; }
            }
            return e.obj ? map : list;
        }
        case 'lambda': return (...args: any[]) => evaluate(e.body, n => e.params.includes(n) ? args[e.params.indexOf(n)] : scope(n));
        case 'call': return or(callFunction(e, scope));
    }
}

export const entries = (v: any): [string | number, any][] => Array.isArray(v) ? v.map((x, i) => [i, x]) : Object.entries(v);

/** A value as text, with {placeholders} for what is not known. */
export const textOf = (v: any): string => v instanceof Unknown ? v.text : String(v);

function member(on: any, key: any): any {
    if (Array.isArray(on)) { return on[Number(key)]; }
    return typeof on === 'object' && Object.prototype.hasOwnProperty.call(on, key) ? on[key] : undefined;
}

const uniq = (l: any[]): any[] => [...new Map(l.map(x => [JSON.stringify(x), x])).values()];

/** The functions that show up in sizes, names, counts and address ranges. Any other stays unknown. */
const FUNCTIONS: Record<string, (...a: any[]) => any> = {
    abs: Math.abs, ceil: Math.ceil, floor: Math.floor,
    max: (...n) => Math.max(...n), min: (...n) => Math.min(...n),
    lower: s => String(s).toLowerCase(), upper: s => String(s).toUpperCase(),
    title: s => String(s).replace(/\b\w/g, c => c.toUpperCase()),
    trimspace: s => String(s).trim(),
    trimprefix: (s, p) => String(s).startsWith(p) ? String(s).slice(p.length) : s,
    trimsuffix: (s, p) => p && String(s).endsWith(p) ? String(s).slice(0, -p.length) : s,
    substr: (s, at, n) => n < 0 ? String(s).slice(at) : String(s).slice(at, at + n),
    replace: (s, a, b) => /^\/.+\/$/.test(a) ? String(s).replace(new RegExp(a.slice(1, -1), 'g'), b) : String(s).split(a).join(b),
    split: (sep, s) => String(s).split(sep), join: (sep, l) => l.flat().join(sep),
    startswith: (s, p) => String(s).startsWith(p), endswith: (s, p) => String(s).endsWith(p),
    format: (f, ...a) => {
        let i = 0;
        return String(f).replace(/%(0?)(\d*)([sdvq%])/g, (_, zero, width, kind) => kind === '%' ? '%'
            : String(kind === 'q' ? JSON.stringify(a[i++]) : a[i++]).padStart(Number(width || 0), zero || ' '));
    },
    length: v => typeof v === 'string' ? v.length : entries(v).length,
    concat: (...l) => l.flat(), flatten: l => l.flat(Infinity), distinct: uniq,
    compact: l => l.filter((x: any) => x !== null && x !== ''),
    sort: l => [...l].sort(), reverse: l => [...l].reverse(),
    element: (l, i) => l[i % l.length], slice: (l, a, b) => l.slice(a, b),
    contains: (l, v) => l.some((x: any) => JSON.stringify(x) === JSON.stringify(v)),
    index: (l, v) => l.indexOf(v), range: (a, b, step = 1) => {
        const [from, to] = b === undefined ? [0, a] : [a, b];
        return step ? Array.from({ length: Math.min(1000, Math.max(0, Math.ceil((to - from) / step))) }, (_, i) => from + i * step) : undefined;
    },
    keys: m => Object.keys(m).sort(), values: m => Object.keys(m).sort().map(k => m[k]),
    merge: (...m) => Object.assign({}, ...m.filter(Boolean)),
    lookup: (m, k, d) => member(m, k) ?? d, zipmap: (k, v) => Object.fromEntries(k.map((x: any, i: number) => [x, v[i]])),
    toset: uniq, tolist: l => l, tomap: m => m, tostring: String, tonumber: Number, tobool: v => v === true || v === 'true',
    coalescelist: (...l) => l.find(x => x?.length), one: l => l[0] ?? null, sum: l => l.reduce((a: number, b: number) => a + b, 0),
    nonsensitive: v => v, sensitive: v => v, jsonencode: v => JSON.stringify(v), jsondecode: v => JSON.parse(v),
    cidrsubnet: (prefix, bits, n) => cidr(prefix, bits, n),
    cidrhost: (prefix, n) => cidr(prefix, 0, 0)?.split('/')[0].replace(/^(.*)$/, (ip: string) => ipText(ipNumber(ip) + n)),
};

const ipNumber = (ip: string): number => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
const ipText = (n: number): string => [24, 16, 8, 0].map(s => Math.floor(n / 2 ** s) % 256).join('.');
export function cidr(prefix: string, bits: number, n: number): string | undefined {
    const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(prefix);
    if (!m) { return undefined; }
    const size = Number(m[2]) + bits;
    if (size > 32) { return undefined; }
    const base = Math.floor(ipNumber(m[1]) / 2 ** (32 - Number(m[2]))) * 2 ** (32 - Number(m[2]));
    return `${ipText(base + n * 2 ** (32 - size))}/${size}`;
}

function callFunction(e: Extract<Expr, { t: 'call' }>, scope: Scope): any {
    if (e.fn === 'try' || e.fn === 'coalesce') {
        for (const a of e.args) {
            const v = evaluate(a, scope);
            if (v instanceof Unknown && e.fn === 'coalesce') { return undefined; }
            if (!(v instanceof Unknown) && (e.fn === 'try' || (v !== null && v !== ''))) { return v; }
        }
        return undefined;
    }
    if (e.fn === 'can') { return !(evaluate(e.args[0], scope) instanceof Unknown); }
    // Bicep and ARM bring their own functions, under names that start with "fn:".
    const fn = e.fn.startsWith('fn:') ? scope(e.fn) : Object.prototype.hasOwnProperty.call(FUNCTIONS, e.fn) ? FUNCTIONS[e.fn] : undefined;
    let args = e.args.map(a => evaluate(a, scope));
    if (e.spread) {
        const last = args.pop();
        if (!Array.isArray(last)) { return undefined; }
        args = [...args, ...last];
    }
    if (!fn || !fn.soft && args.some(a => a instanceof Unknown || a instanceof Lazy)) { return undefined; }
    try {
        const v = fn(...args);
        return typeof v === 'number' && Number.isNaN(v) ? undefined : v;
    } catch { return undefined; }
}

/** Source-like text for an expression, shown where a value is not known yet. */
export function show(e: Expr): string {
    switch (e.t) {
        case 'lit': return typeof e.v === 'string' ? e.v : String(e.v);
        case 'raw': case 'tpl': case 'call': return e.src;
        case 'ref': return e.name;
        case 'get': return e.key.t === 'lit' && typeof e.key.v === 'string' && /^[\w-]+$/.test(e.key.v) ? `${show(e.on)}.${e.key.v}` : `${show(e.on)}[${show(e.key)}]`;
        case 'splat': return [`${show(e.on)}[*]`, ...e.rest].join('.');
        case 'list': return `[${e.items.map(show).join(', ')}]`;
        case 'un': return e.op + show(e.a);
        case 'bin': return `${show(e.a)} ${e.op} ${show(e.b)}`;
        case 'if': return `${show(e.c)} ? ${show(e.a)} : ${show(e.b)}`;
        default: return '(known after apply)';
    }
}

/** Every dotted path mentioned in an expression, e.g. ["azurerm_subnet.app.id", "var.size"]. */
export function references(e: Expr, out: string[][] = []): string[][] {
    const path = (x: Expr): string[] | undefined => {
        if (x.t === 'ref') { return [x.name]; }
        if (x.t === 'splat') { return path(x.on); }
        if (x.t !== 'get') { return undefined; }
        const on = path(x.on);
        return on && (x.key.t === 'lit' && typeof x.key.v === 'string' ? [...on, x.key.v] : on);
    };
    const p = path(e);
    if (p) { out.push(p); }
    switch (e.t) {
        case 'tpl': e.parts.forEach(x => typeof x !== 'string' && references(x, out)); break;
        case 'list': e.items.forEach(x => references(x, out)); break;
        case 'obj': e.items.forEach(([k, v]) => { references(k, out); references(v, out); }); break;
        case 'get': if (!p) { references(e.on, out); } references(e.key, out); break;
        case 'splat': if (!p) { references(e.on, out); } break;
        case 'call': e.args.forEach(x => references(x, out)); break;
        case 'un': references(e.a, out); break;
        case 'bin': references(e.a, out); references(e.b, out); break;
        case 'if': references(e.c, out); references(e.a, out); references(e.b, out); break;
        case 'for': [e.in, e.key, e.val, e.cond].forEach(x => x && references(x, out)); break;
    }
    return out;
}
