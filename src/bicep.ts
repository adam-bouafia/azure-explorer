/** Reads Bicep: text -> tokens -> declarations. The values are worked out in deployment.ts. */
import { Expr, Span, show } from './hcl';
import { Loop, Template, call, emptyTemplate, literal } from './template';

interface Token { k: 'id' | 'num' | 'str' | 'op' | 'nl' | 'eof'; s: string; parts?: (string | Expr)[]; line: number; at: number; end: number }

const OPS = ['...', '&&', '||', '??', '==', '!=', '=~', '!~', '<=', '>=', '=>', '::', '.?', '[?'];
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r' };

function tokenize(src: string, firstLine: number): Token[] {
    const out: Token[] = [];
    let i = 0, line = firstLine;
    const push = (k: Token['k'], at: number, parts?: Token['parts'], l = line) => out.push({ k, s: src.slice(at, i), parts, line: l, at, end: i });
    while (i < src.length) {
        const c = src[i], at = i;
        if (c === '\n') { i++; push('nl', at); line++; continue; }
        if (/\s/.test(c) || c === '\uFEFF') { i++; continue; }
        if (c === '#' || src.startsWith('//', i)) { while (i < src.length && src[i] !== '\n') { i++; } continue; }
        if (src.startsWith('/*', i)) {
            const close = src.indexOf('*/', i + 2);
            i = close < 0 ? src.length : close + 2;
            line += src.slice(at, i).split('\n').length - 1;
            continue;
        }
        const raw = /^(\$*)'''/.exec(src.slice(i, i + 12));
        if (raw) {
            const from = i + raw[0].length, close = src.indexOf("'''", from);
            if (close < 0) { throw new Error(`Line ${line}: this text is never closed`); }
            const start = line;
            i = close + 3;
            while (src[i] === "'") { i++; }
            const body = src.slice(from, i - 3).replace(/^\r?\n/, '');
            line += src.slice(at, i).split('\n').length - 1;
            push('str', at, raw[1] ? template(body, start, raw[1] + '{', false) : [body], start);
            continue;
        }
        if (c === "'") {
            const close = closeQuote(src, i, line);
            i = close + 1;
            push('str', at, template(src.slice(at + 1, close), line, '${', true));
            continue;
        }
        const word = /^(\d+|[A-Za-z_]\w*)/.exec(src.slice(i, i + 300));
        if (word) { i += word[0].length; push(/^\d/.test(word[0]) ? 'num' : 'id', at); continue; }
        i += (OPS.find(o => src.startsWith(o, i)) ?? c).length;
        push('op', at);
    }
    out.push({ k: 'eof', s: '', line, at: i, end: i });
    return out;
}

function closeQuote(src: string, i: number, line: number): number {
    for (let j = i + 1; j < src.length && src[j] !== '\n'; j++) {
        if (src[j] === '\\') { j++; continue; }
        if (src[j] === "'") { return j; }
        if (src.startsWith('${', j)) { j = closeBrace(src, j + 1, line); }
    }
    throw new Error(`Line ${line}: this text is never closed`);
}
function closeBrace(src: string, i: number, line: number): number {
    let depth = 0;
    for (let j = i; j < src.length; j++) {
        if (src[j] === "'") { j = closeQuote(src, j, line); continue; }
        if (src[j] === '{') { depth++; }
        if (src[j] === '}' && --depth === 0) { return j; }
    }
    throw new Error(`Line ${line}: \${ is never closed`);
}

function template(text: string, line: number, open: string, escapes: boolean): (string | Expr)[] {
    const parts: (string | Expr)[] = [];
    let buf = '';
    for (let i = 0; i < text.length; i++) {
        if (escapes && text[i] === '\\') {
            const n = text[++i], code = n === 'u' && /^\{([0-9a-fA-F]+)\}/.exec(text.slice(i + 1));
            if (code) { buf += String.fromCodePoint(parseInt(code[1], 16)); i += code[0].length; } else { buf += ESCAPES[n] ?? n; }
        } else if (text.startsWith(open, i)) {
            const from = i + open.length, end = closeBrace(text, from - 1, line);
            if (buf) { parts.push(buf); buf = ''; }
            parts.push(new Parser(text.slice(from, end), '', line).only());
            i = end;
        } else { buf += text[i]; }
    }
    if (buf || !parts.length) { parts.push(buf); }
    return parts;
}

const PRECEDENCE: Record<string, number> = { '??': 1, '||': 2, '&&': 3, '==': 4, '!=': 4, '=~': 4, '!~': 4, '<': 5, '>': 5, '<=': 5, '>=': 5, '+': 6, '-': 6, '*': 7, '/': 7, '%': 7 };

class Parser {
    private toks: Token[];
    private p = 0;
    readonly out: Template;
    /** Where every value and every key is in the text. */
    readonly spans = new Map<Expr, Span>();
    private inside?: string;
    private readonly nullable = new Set<string>();

    constructor(private src: string, file: string, line = 1) { this.toks = tokenize(src, line); this.out = emptyTemplate(file); }

    private get cur(): Token { return this.toks[this.p]; }
    private is(s: string): boolean { return (this.cur.k === 'op' || this.cur.k === 'id') && this.cur.s === s; }
    private isName(): boolean { return this.cur.k === 'id'; }
    private skip(): void { while (this.cur.k === 'nl') { this.p++; } }
    private take(s: string): boolean { if (this.is(s)) { this.p++; return true; } return false; }
    private need(s: string): void { if (!this.take(s)) { this.fail(`expected "${s}"`); } }
    private name(): string { if (this.cur.k !== 'id') { this.fail('expected a name'); } return this.toks[this.p++].s; }
    private text(): string { if (this.cur.k !== 'str') { this.fail('expected a text'); } return this.toks[this.p++].parts!.map(p => typeof p === 'string' ? p : show(p)).join(''); }
    private fail(why: string): never { throw new Error(`Line ${this.cur.line}: ${why}, found ${this.cur.k === 'eof' ? 'the end of the file' : this.cur.k === 'nl' ? 'the end of the line' : `"${this.cur.s}"`}`); }
    /** Is this the operator that comes next, maybe on a following line? */
    private ahead(test: (t: Token) => boolean): boolean {
        let i = this.p;
        while (this.toks[i].k === 'nl') { i++; }
        if (!test(this.toks[i])) { return false; }
        this.p = i;
        return true;
    }

    only(): Expr { this.skip(); const e = this.expr(); this.skip(); if (this.cur.k !== 'eof') { this.fail('unexpected text'); } return e; }

    file(): this {
        for (;;) {
            this.skip();
            if (this.done(1)) { return this; }
            this.decorators();
            this.statement();
            if (this.cur.k !== 'nl' && this.cur.k !== 'eof') { this.fail('expected the end of the line'); }
        }
    }

    private decorators(): void { while (this.take('@')) { this.postfix(this.primary()); this.skip(); } }

    private statement(): void {
        const word = this.name(), { out } = this;
        switch (word) {
            case 'targetScope': case 'metadata': case 'assert':
                if (word !== 'targetScope') { this.name(); }
                this.need('='); this.expr(); return;
            case 'using': case 'extends': case 'extension': case 'provider': return this.line();
            case 'type': { const name = this.name(); this.need('='); if (this.type()) { this.nullable.add(name); } return; }
            case 'import': return this.import();
            case 'param': {
                const name = this.name(), kind = this.cur.s, nullable = this.type() || this.nullable.has(kind);
                out.params.set(name, { fallback: this.take('=') ? this.expr() : undefined, nullable });
                return;
            }
            case 'var': { const name = this.name(); this.type(); this.need('='); out.vars.set(name, this.expr()); return; }
            case 'output': { const name = this.name(); this.type(); this.need('='); out.outputs.set(name, this.valued()); return; }
            case 'func': {
                const name = this.name(), params: string[] = [];
                this.need('(');
                for (this.skip(); !this.take(')'); this.skip()) { params.push(this.name()); this.type(); this.take(','); }
                this.type(); this.need('=>'); this.skip();
                out.functions.set(name.toLowerCase(), { params, body: this.expr() });
                return;
            }
            case 'resource': this.resource(); return;
            case 'module': {
                const { line } = this.toks[this.p - 1], symbol = this.name(), source = this.text();
                this.need('=');
                out.modules.push({ symbol, source, line, ...this.deployed() });
                return;
            }
            default: this.p--; this.fail('expected param, var, resource, module or output');
        }
    }

    /** Skips the rest of a declaration that holds no values. */
    private line(): void {
        for (let depth = 0; !this.done(depth); this.p++) { depth += this.depth(); }
    }
    private done(depth: number): boolean { return this.cur.k === 'eof' || depth <= 0 && this.cur.k === 'nl'; }
    private depth(): number { return this.cur.k !== 'op' ? 0 : '{[('.includes(this.cur.s[0]) ? 1 : '}])'.includes(this.cur.s) ? -1 : 0; }

    /** Skips a type. Returns whether it allows null. */
    private type(): boolean {
        let last = '';
        for (let depth = 0; !this.done(1); this.p++) {
            const d = this.depth();
            if (depth === 0 && (this.cur.k === 'nl' || ['=', ',', '=>'].includes(this.cur.s) && this.cur.k === 'op' || d < 0)) { break; }
            depth += d;
            last = this.cur.s;
        }
        return last === '?';
    }

    private import(): void {
        const names = new Map<string, string>();
        let all: string | undefined;
        if (this.take('*')) { this.need('as'); all = this.name(); }
        else if (this.take('{')) {
            for (this.skip(); !this.take('}'); this.skip()) { const from = this.name(); names.set(this.take('as') ? this.name() : from, from); this.take(','); }
        } else { return this.line(); }
        this.need('from');
        this.out.imports.push({ from: this.text(), names, all });
        this.line();
    }

    private resource(): void {
        const { line } = this.toks[this.p - 1], name = this.name(), inside = this.inside;
        const full = this.text();
        let [type] = full.split('@');
        if (inside && !type.includes('.')) { type = `${this.out.resources.find(r => r.symbol === inside)!.type}/${type}`; }
        const existing = this.take('existing');
        this.need('=');
        const symbol = inside ? `${inside}::${name}` : name;
        // Listed before its body is read, because resources nested in it look their parent up.
        const declared = { symbol, type, head: `resource ${name} '${full}' = {`, existing, line, inside, body: literal({}) as Expr };
        this.out.resources.push(declared);
        this.inside = symbol;
        Object.assign(declared, this.deployed());
        this.inside = inside;
    }

    /** { ... }, if (x) { ... } or [for a in b: { ... }] */
    private deployed(): { body: Expr; condition?: Expr; loop?: Loop } {
        this.skip();
        if (this.take('if')) { this.need('('); this.skip(); const condition = this.expr(); this.skip(); this.need(')'); this.skip(); return { condition, body: this.expr() }; }
        if (!this.is('[')) { return { body: this.expr() }; }
        this.need('['); this.skip();
        const loop = this.forHead(), inner = this.deployed();
        this.skip(); this.need(']');
        return { ...inner, loop };
    }

    private forHead(): Loop {
        this.need('for');
        let item: string, index: string | undefined;
        if (this.take('(')) { item = this.name(); this.need(','); index = this.name(); this.need(')'); } else { item = this.name(); }
        this.need('in');
        const over = this.expr();
        this.skip(); this.need(':'); this.skip();
        return { over, item, index };
    }

    private valued(): Expr { this.skip(); return this.expr(); }

    expr(): Expr {
        const from = this.cur.at, e = this.choice();
        this.spans.set(e, { from, to: this.toks[this.p - 1].end });
        return e;
    }

    private choice(): Expr {
        const start = this.cur;
        const lambda = this.lambda();
        if (lambda) { return lambda; }
        const c = this.binary(0);
        if (!this.ahead(t => t.k === 'op' && t.s === '?')) { return c; }
        this.need('?'); this.skip();
        const a = this.expr();
        if (!this.ahead(t => t.k === 'op' && t.s === ':')) { throw new Error(`Line ${start.line}: expected ":" after "?"`); }
        this.need(':'); this.skip();
        return { t: 'if', c, a, b: this.expr() };
    }

    private lambda(): Expr | undefined {
        const save = this.p, params: string[] = [];
        if (this.cur.k === 'id') { params.push(this.name()); }
        else if (this.take('(')) { while (this.isName()) { params.push(this.name()); this.take(','); } if (!this.take(')')) { this.p = save; return undefined; } }
        if (this.p === save || !this.take('=>')) { this.p = save; return undefined; }
        this.skip();
        return { t: 'lambda', params, body: this.expr() };
    }

    private binary(min: number): Expr {
        const from = this.cur.at;
        let a = this.unary();
        for (;;) {
            // A line that starts with "-" is a new array item, not a subtraction.
            if (!this.ahead(t => t.k === 'op' && PRECEDENCE[t.s] > min && (t === this.cur || t.s !== '-'))) { return a; }
            const op = this.toks[this.p++].s;
            this.skip();
            const b = this.binary(PRECEDENCE[op]);
            const src = this.src.slice(from, this.toks[this.p - 1].end);
            a = op === '/' ? call('div', [a, b], src) : { t: 'bin', op, a, b };
        }
    }

    private unary(): Expr {
        for (const op of ['!', '-']) { if (this.take(op)) { return { t: 'un', op, a: this.unary() }; } }
        return this.postfix(this.primary());
    }

    private postfix(e: Expr): Expr {
        const from = this.toks[this.p - 1].at;
        let safe = false;
        for (;;) {
            const op = this.cur.k === 'op' ? this.cur.s : '';
            if (op === '.' || op === '.?' || op === '::') {
                this.p++;
                const key = this.name();
                safe ||= op === '.?';
                if (this.is('(')) {
                    const args = this.args();
                    const src = this.src.slice(from, this.toks[this.p - 1].end);
                    // az.resourceGroup() is resourceGroup(); storage.listKeys() has an answer only after deployment.
                    e = e.t === 'ref' && /^(az|sys)$/.test(e.name) ? call(key, args, src) : { t: 'raw', src };
                } else if (op === '::' && e.t === 'ref') { e = { t: 'ref', name: `${e.name}::${key}` }; }
                else { e = { t: 'get', on: e, key: literal(key), safe }; }
            } else if (op === '[' || op === '[?') {
                this.p++; this.skip();
                safe ||= op === '[?';
                const key = this.expr();
                this.skip(); this.need(']');
                e = { t: 'get', on: e, key, safe };
            } else if (op === '!') { this.p++; } else { return e; }
        }
    }

    private args(): Expr[] { this.need('('); return this.items(')'); }

    private items(close: string): Expr[] {
        const items: Expr[] = [];
        for (;;) {
            this.skip();
            if (this.take(close)) { return items; }
            if (this.take('...')) { items.push(call('...', [this.expr()], '...')); } else { items.push(this.expr()); }
            this.take(',');
        }
    }

    private primary(): Expr {
        const t = this.toks[this.p++];
        if (t.k === 'num') { return literal(Number(t.s)); }
        if (t.k === 'str') {
            const parts = t.parts!;
            return parts.length === 1 && typeof parts[0] === 'string' ? literal(parts[0]) : { t: 'tpl', parts, src: t.s.replace(/^'|'$/g, '') };
        }
        if (t.k === 'id') {
            if (t.s === 'true' || t.s === 'false') { return literal(t.s === 'true'); }
            if (t.s === 'null') { return literal(null); }
            if (this.is('(')) { const args = this.args(); return call(t.s, args, this.src.slice(t.at, this.toks[this.p - 1].end)); }
            return { t: 'ref', name: t.s };
        }
        if (t.s === '(') { this.skip(); const e = this.expr(); this.skip(); this.need(')'); return e; }
        if (t.s === '{') { return this.object(); }
        if (t.s === '[') {
            this.skip();
            if (this.is('for')) {
                const { over, item, index } = this.forHead();
                const cond = this.take('if') ? this.postfix(this.primary()) : undefined;
                this.skip();
                const val = this.expr();
                this.skip(); this.need(']');
                return { t: 'for', k: index, v: item!, in: over, val, cond, obj: false, group: false };
            }
            const items = this.items(']');
            return items.some(isSpread) ? call('concat', items.map(i => isSpread(i) ? i.args[0] : { t: 'list', items: [i] }), '[...]') : { t: 'list', items };
        }
        this.p--;
        return this.fail('expected a value');
    }

    private object(): Expr {
        const groups: Expr[] = [];
        let items: [Expr, Expr][] = [];
        for (;;) {
            this.skip();
            this.take(',');
            this.skip();
            if (this.take('}')) { break; }
            if (this.is('@')) { this.decorators(); }
            if (this.is('resource') && this.toks[this.p + 1].k === 'id') { this.p++; this.resource(); continue; }
            if (this.take('...')) { groups.push({ t: 'obj', items }, this.expr()); items = []; continue; }
            const { at, end } = this.cur, key: Expr = this.cur.k === 'str' ? this.primary() : literal(this.name());
            this.spans.set(key, { from: at, to: end });
            this.need(':'); this.skip();
            items.push([key, this.expr()]);
        }
        return groups.length ? call('shallowMerge', [{ t: 'list', items: [...groups, { t: 'obj', items }] }], '{...}') : { t: 'obj', items };
    }
}
const isSpread = (e: Expr): e is Extract<Expr, { t: 'call' }> => e.t === 'call' && e.fn === 'fn:...';

/** Also reads a .bicepparam file, which is a Bicep file with only values. */
export const parseBicep = (src: string, file: string): Template => new Parser(src, file).file().out;
export const locateBicep = (src: string): { out: Template; spans: Map<Expr, Span> } => new Parser(src, '').file();
