/** Loads a Terraform root module: variables, locals, tfvars, local modules, count and for_each. */
import * as fs from 'fs';
import * as path from 'path';
import { readCode } from './source';
import { Block, Body, Expr, Lazy, Place, Scope, Unknown, entries, evaluate, isKnown, parseHcl, references, show } from './hcl';

export type Attrs = Record<string, any>;
export interface Instance {
    key?: string | number; attrs: Attrs; notes?: string[];
    /** What a Bicep file says, before it was turned into Terraform's names. `head` is how the code starts there. */
    arm?: { type: string; head: string; body: any };
}
interface Ref { to: string; via: string }
export interface Resource {
    /** Terraform address without instance keys, e.g. module.web.azurerm_subnet.app */
    address: string;
    type: string;
    name: string;
    file: string;
    line: number;
    instances: Instance[];
    /** True when count or for_each depends on something only `terraform apply` knows. */
    countUnknown: boolean;
    refs: Ref[];
    /** The code itself: a block in Terraform, an object in Bicep. */
    code?: Place<Body | Expr>;
}
interface ModuleCall { name: string; source: string; resolved: boolean }
interface Problem { file: string; message: string }
export interface Project {
    language: 'terraform' | 'bicep' | 'arm';
    /** Folder name, or file name for Bicep and ARM, where one folder can hold several. */
    title: string;
    dir: string;
    resources: Resource[];
    modules: ModuleCall[];
    problems: Problem[];
    /** Variables without a value: their users cannot be priced exactly. */
    unsetVariables: string[];
    providers: { name: string; version?: string }[];
    backend?: string;
    requiredVersion?: string;
    varFiles: string[];
    /** Variables whose value breaks a rule in the code: a validation block, @allowed, @minValue or @maxValue. */
    refused: () => string[];
}

const MAX_INSTANCES = 1000;
const MAX_DEPTH = 10;

type Inputs = Record<string, Place>;
interface Call { keys: Instances; children: Module[] }
interface Instances { list: { key?: string | number; value?: any }[]; unknown: boolean }

export class LazyMap extends Lazy {
    private memo = new Map<string, any>();
    private busy = new Set<string>();
    constructor(private compute: (key: string) => any) { super(); }
    get(k: string | number): any {
        const key = String(k);
        if (this.memo.has(key)) { return this.memo.get(key); }
        if (this.busy.has(key)) { return undefined; } // reference cycle
        this.busy.add(key);
        const v = this.compute(key);
        this.busy.delete(key);
        this.memo.set(key, v);
        return v;
    }
}

class Module {
    readonly blocks: Block[] = [];
    readonly calls = new Map<string, Call>();
    private readonly variables = new Map<string, { block: Block; file: string }>();
    private readonly locals = new Map<string, { e: Expr; file: string }>();
    private readonly outputs = new Map<string, Block>();
    private readonly managed = new Map<string, { block: Block; file: string }>();
    private readonly roots: Record<string, any>;

    constructor(
        readonly dir: string, readonly prefix: string, private readonly inputs: Inputs,
        readonly project: Project, readonly depth: number, private readonly parent?: { module: Module; call: Block }
    ) {
        const calls: [Block, string][] = [];
        for (const file of tfFiles(dir)) {
            for (const block of this.read(file).blocks) {
                this.blocks.push(block);
                const [first, second] = block.labels;
                if (block.type === 'variable') { this.variables.set(first, { block, file }); }
                else if (block.type === 'output') { this.outputs.set(first, block); }
                else if (block.type === 'locals') { Object.entries(block.body.attrs).forEach(([k, e]) => this.locals.set(k, { e, file })); }
                else if (block.type === 'resource') { this.managed.set(`${first}.${second}`, { block, file }); }
                else if (block.type === 'module') { calls.push([block, file]); }
            }
        }
        this.roots = {
            var: new LazyMap(k => this.variable(k)),
            local: new LazyMap(k => { const l = this.locals.get(k); return l && evaluate(l.e, this.scope); }),
            module: new LazyMap(k => this.moduleValue(k)),
            path: { module: '.', root: '.', cwd: '.' },
            terraform: { workspace: 'default' },
        };
        for (const [block, file] of calls) { this.call(block, file); }
    }

    private read(file: string): Body {
        try { return parseHcl(readCode(file)); }
        catch (e: any) {
            this.project.problems.push({ file: path.relative(this.project.dir, file), message: e.message });
            return { attrs: {}, blocks: [], spans: {} };
        }
    }

    readonly scope: Scope = name => {
        if (Object.prototype.hasOwnProperty.call(this.roots, name)) { return this.roots[name]; }
        if (![...this.managed.keys()].some(k => k.startsWith(name + '.'))) { return undefined; }
        return this.roots[name] = new LazyMap(n => this.resourceValue(`${name}.${n}`));
    };

    private given(name: string): any { const from = this.inputs[name]; return from && evaluate(from.e, from.scope); }

    readonly look = (name: string): Place | undefined => {
        const [root, key] = name.split('.'), here = { scope: this.scope, look: this.look }, local = this.locals.get(key), variable = this.variables.get(key);
        if (root === 'local') { return local && { ...local, ...here }; }
        if (root !== 'var') { return undefined; }
        const given = this.given(key), fallback = variable?.block.body.attrs.default;
        return given !== undefined && given !== null ? this.inputs[key] : fallback && { e: fallback, file: variable!.file, ...here };
    };

    refused(): string[] {
        const broken = (b: Block) => b.type === 'validation' && !!b.body.attrs.condition && evaluate(b.body.attrs.condition, this.scope) === false;
        return [...[...this.variables].filter(([, { block }]) => block.body.blocks.some(broken)).map(([name]) => this.prefix + name), ...[...this.calls.values()].flatMap(c => c.children.flatMap(m => m.refused()))];
    }

    private variable(name: string): any {
        const block = this.variables.get(name)?.block;
        const given = this.given(name);
        const fallback = block?.body.attrs.default;
        const value = given !== undefined && given !== null ? given : fallback ? evaluate(fallback, this.scope) : given;
        if (value === undefined) {
            if (!this.parent && !this.project.unsetVariables.includes(name)) { this.project.unsetVariables.push(name); }
            return undefined;
        }
        return block?.body.attrs.type ? withOptionals(block.body.attrs.type, value) : value;
    }

    private moduleValue(name: string): any {
        const call = this.calls.get(name);
        if (!call?.children.length) { return undefined; }
        const outputs = (m: Module) => new LazyMap(k => {
            const out = m.outputs.get(k)?.body.attrs.value;
            return out && evaluate(out, m.scope);
        });
        const single = outputs(call.children[0]);
        return new LazyMap(k => {
            const i = call.keys.list.findIndex(x => x.key !== undefined && String(x.key) === k);
            return i >= 0 ? outputs(call.children[i]) : single.get(k);
        });
    }

    private resourceValue(id: string): any {
        const found = this.managed.get(id);
        if (!found) { return undefined; }
        const { block } = found;
        const inst = this.instances(block);
        const one = (i: Instances['list'][number]) => {
            const scope = this.instanceScope(i);
            return new LazyMap(k => {
                if (block.body.attrs[k]) { return evaluate(block.body.attrs[k], scope); }
                return block.body.blocks.some(b => b.type === k || b.labels[0] === k) ? evaluateBody(block.body, scope)[k] : undefined;
            });
        };
        const first = one(inst.list[0] ?? {});
        return new LazyMap(k => {
            const i = inst.list.find(x => x.key !== undefined && String(x.key) === k);
            return i ? one(i) : first.get(k);
        });
    }

    instanceScope(i: { key?: string | number; value?: any }): Scope {
        return n => n === 'count' ? { index: i.key ?? 0 } : n === 'each' && i.key !== undefined ? { key: i.key, value: i.value } : this.scope(n);
    }

    instances(block: Block): Instances {
        const { count, for_each } = block.body.attrs;
        if (count) {
            const n = evaluate(count, this.scope);
            if (!isKnown(n) || Number.isNaN(Number(n))) { return { list: [{ key: 0 }], unknown: true }; }
            return { list: Array.from({ length: Math.min(MAX_INSTANCES, Math.max(0, Number(n))) }, (_, key) => ({ key })), unknown: false };
        }
        if (for_each) {
            const v = evaluate(for_each, this.scope);
            if (!isKnown(v) || typeof v !== 'object' || v instanceof Lazy) { return { list: [{}], unknown: true }; }
            const list = Array.isArray(v) ? v.map(x => ({ key: String(x), value: x })) : Object.entries(v).map(([key, value]) => ({ key, value }));
            return { list: list.slice(0, MAX_INSTANCES), unknown: false };
        }
        return { list: [{}], unknown: false };
    }

    private call(block: Block, file: string): void {
        const { source, version: _v, count: _c, for_each: _f, providers: _p, depends_on: _d, ...args } = block.body.attrs;
        const src = source ? String(evaluate(source, this.scope)) : '';
        const local = /^\.\.?(\/|$)/.test(src) ? path.resolve(this.dir, src) : undefined;
        const resolved = !!local && fs.existsSync(local) && this.depth < MAX_DEPTH;
        this.project.modules.push({ name: `${this.prefix}module.${block.labels[0]}`, source: src, resolved });
        const keys = resolved ? this.instances(block) : { list: [], unknown: false };
        const children = keys.list.map(i => {
            const scope = this.instanceScope(i);
            const inputs: Inputs = Object.fromEntries(Object.entries(args).map(([k, e]) => [k, { e, file, scope, look: this.look }]));
            return new Module(local!, `${this.prefix}module.${block.labels[0]}.`, inputs, this.project, this.depth + 1, { module: this, call: block });
        });
        this.calls.set(block.labels[0], { keys, children });
    }

    collect(into: Map<string, Resource>, countUnknown = false): void {
        for (const { block, file } of this.managed.values()) {
            const [type, name] = block.labels;
            if (!/^(azurerm|azapi)_/.test(type)) { continue; }
            const address = `${this.prefix}${type}.${name}`;
            const found = this.instances(block);
            const instances = found.list.map(i => ({ key: i.key, attrs: evaluateBody(block.body, this.instanceScope(i)) }));
            const existing = into.get(address);
            if (existing) { existing.instances.push(...instances); continue; }
            into.set(address, {
                address, type, name, file: path.relative(this.project.dir, file), line: block.line,
                instances, countUnknown: countUnknown || found.unknown, refs: this.refsOf(block.body, address),
                code: { e: block.body, file, scope: this.scope, look: this.look }
            });
        }
        for (const call of this.calls.values()) { call.children.forEach(c => c.collect(into, countUnknown || call.keys.unknown)); }
    }

    private refsOf(body: Body, self: string): Ref[] {
        const found = new Map<string, Ref>();
        const visit = (b: Body, at: string) => {
            for (const [k, e] of Object.entries(b.attrs)) {
                const via = at || k;
                for (const to of this.targets(e, new Set())) { if (to !== self && !found.has(to + via)) { found.set(to + via, { to, via }); } }
            }
            b.blocks.forEach(x => visit(x.body, at || (x.type === 'dynamic' ? x.labels[0] : x.type)));
        };
        visit(body, '');
        return [...found.values()];
    }

    /** Resource addresses an expression leads to, followed through locals, variables and module outputs. */
    private targets(e: Expr, seen: Set<string>): string[] {
        return references(e).flatMap(([root, name, ...rest]) => {
            const id = `${this.prefix}${root}.${name}.${rest.join('.')}`;
            if (!name || seen.has(id)) { return []; }
            const next = new Set(seen).add(id);
            if (root === 'local') { const l = this.locals.get(name); return l ? this.targets(l.e, next) : []; }
            if (root === 'var') { const a = this.parent?.call.body.attrs[name]; return a ? this.parent!.module.targets(a, next) : []; }
            if (root === 'module') {
                const child = this.calls.get(name)?.children[0];
                // module.net["a"].subnet_id has the key in front of the output name
                const field = rest.find(f => child?.outputs.has(f));
                const out = field && child?.outputs.get(field)?.body.attrs.value;
                return child && out ? child.targets(out, next) : [];
            }
            return this.managed.has(`${root}.${name}`) ? [`${this.prefix}${root}.${name}`] : [];
        });
    }
}

/** Nested blocks become objects; a block that appears more than once becomes a list. */
function evaluateBody(body: Body, scope: Scope): Attrs {
    const out: Attrs = {};
    for (const [k, e] of Object.entries(body.attrs)) { if (!['count', 'for_each', 'depends_on', 'provider'].includes(k)) { out[k] = evaluate(e, scope); } }
    const add = (type: string, value: any) => { out[type] = out[type] === undefined ? value : [].concat(out[type], value); };
    for (const b of body.blocks) {
        if (['lifecycle', 'provisioner', 'connection'].includes(b.type)) { continue; }
        if (b.type !== 'dynamic') { add(b.type, evaluateBody(b.body, scope)); continue; }
        const content = b.body.blocks.find(x => x.type === 'content');
        const each = b.body.attrs.for_each && evaluate(b.body.attrs.for_each, scope);
        if (!content) { continue; }
        const iterator = b.body.attrs.iterator ? show(b.body.attrs.iterator) : b.labels[0];
        const items = isKnown(each) && typeof each === 'object' && !(each instanceof Lazy) ? entries(each).slice(0, MAX_INSTANCES) : [[new Unknown('?'), new Unknown('?')]];
        for (const [key, value] of items) {
            add(b.labels[0], evaluateBody(content.body, n => n === iterator ? { key, value } : scope(n)));
        }
    }
    return out;
}

/** Fills in the defaults of optional(type, default) inside a variable's type. */
function withOptionals(type: Expr, value: any): any {
    if (type.t !== 'call' || !isKnown(value) || typeof value !== 'object' || value instanceof Lazy) { return value; }
    const [inner] = type.args;
    if (['list', 'set', 'map'].includes(type.fn) && inner) {
        return Array.isArray(value) ? value.map(v => withOptionals(inner, v)) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withOptionals(inner, v)]));
    }
    if (type.fn !== 'object' || inner?.t !== 'obj') { return value; }
    const out = { ...value };
    for (const [k, t] of inner.items) {
        const key = show(k);
        const optional = t.t === 'call' && t.fn === 'optional' ? t : undefined;
        if (!isKnown(out[key]) && !(out[key] instanceof Unknown)) { out[key] = optional?.args[1] ? evaluate(optional.args[1], () => undefined) : null; }
        out[key] = withOptionals(optional ? optional.args[0] : t, out[key]);
    }
    return out;
}

export function tfFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile() && f.name.endsWith('.tf')).map(f => path.join(dir, f.name)).sort();
}

export function loadProject(dir: string, varFile?: string): Project {
    const project: Project = { language: 'terraform', title: path.basename(dir), dir, resources: [], modules: [], problems: [], unsetVariables: [], providers: [], varFiles: [], refused: () => root.refused() };
    const names = fs.readdirSync(dir).sort();
    // Terraform's own order: terraform.tfvars, then *.auto.tfvars, then -var-file.
    const files = [...names.filter(n => n === 'terraform.tfvars'), ...names.filter(n => n.endsWith('.auto.tfvars'))].map(n => path.join(dir, n));
    if (varFile) {
        const chosen = path.resolve(dir, varFile);
        if (fs.existsSync(chosen)) { files.push(chosen); } else { project.problems.push({ file: varFile, message: 'This variable file does not exist' }); }
    }
    const inputs: Inputs = {};
    for (const file of files) {
        const name = path.relative(dir, file);
        try {
            for (const [k, e] of Object.entries(parseHcl(readCode(file)).attrs)) { inputs[k] = { e, file, scope: () => undefined, look: () => undefined }; }
            project.varFiles.push(name);
        } catch (e: any) { project.problems.push({ file: name, message: e.message }); }
    }
    const root = new Module(dir, '', inputs, project, 0);
    const found = new Map<string, Resource>();
    root.collect(found);
    project.resources = [...found.values()];
    linkByName(project.resources);
    settings(root, project);
    return project;
}

/** `resource_group_name = "rg-shop"` points at a resource just as much as a reference does. */
function linkByName(resources: Resource[]): void {
    const names = new Map<string, string>();
    for (const r of resources) {
        const kind = r.type === 'azurerm_resource_group' ? 'resource_group_name' : r.type === 'azurerm_virtual_network' ? 'virtual_network_name' : undefined;
        if (kind) { r.instances.forEach(i => typeof i.attrs.name === 'string' && names.set(`${kind}:${i.attrs.name}`, r.address)); }
    }
    for (const r of resources) {
        for (const via of ['resource_group_name', 'virtual_network_name']) {
            const to = names.get(`${via}:${r.instances[0]?.attrs[via]}`);
            if (to && to !== r.address && !r.refs.some(x => x.to === to)) { r.refs.push({ to, via }); }
        }
    }
}

function settings(root: Module, project: Project): void {
    const versions = new Map<string, string | undefined>();
    for (const block of root.blocks) {
        if (block.type === 'provider') { versions.set(block.labels[0], versions.get(block.labels[0])); }
        if (block.type !== 'terraform') { continue; }
        if (block.body.attrs.required_version) { project.requiredVersion = String(evaluate(block.body.attrs.required_version, root.scope)); }
        for (const b of block.body.blocks) {
            if (b.type === 'backend') { project.backend = b.labels[0]; }
            if (b.type === 'cloud') { project.backend = 'HCP Terraform'; }
            if (b.type === 'required_providers') {
                for (const [name, e] of Object.entries(b.body.attrs)) { versions.set(name, evaluate(e, root.scope)?.version); }
            }
        }
    }
    project.providers = [...versions].map(([name, version]) => ({ name, version }));
}

export const known = <T = any>(v: any): T | undefined => isKnown(v) ? v : undefined;
export const list = (v: any): any[] => v === undefined || v === null ? [] : Array.isArray(v) ? v : [v];

/** Azure region of a resource: its own location, else that of what it hangs under. */
export function regionOf(r: Resource, attrs: Attrs, all: Map<string, Resource>, seen = new Set<string>()): string | undefined {
    const own = known(attrs.location);
    if (typeof own === 'string') { return own.toLowerCase().replace(/[^a-z0-9]/g, ''); }
    seen.add(r.address);
    for (const { to } of r.refs) {
        const next = all.get(to);
        const found = next?.instances.length && !seen.has(to) ? regionOf(next, next.instances[0].attrs, all, seen) : undefined;
        if (found) { return found; }
    }
    return undefined;
}
