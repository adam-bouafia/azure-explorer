/** Works out what a Bicep file or an ARM template deploys: parameters, variables, loops, conditions, modules and links. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readCode } from './source';
import { Expr, Lazy, Place, Scope, Unknown, cidr, entries, evaluate, isKnown, parseValue, textOf } from './hcl';
import { Attrs, LazyMap, Project, Resource } from './terraform';
import { INLINE, describe } from './armtypes';
import { Declared, ModuleDeclaration, ResourceDeclaration, Template, itemOf } from './template';
import { parseBicep } from './bicep';
import { parseArm, parseArmParams } from './armjson';

const MAX_INSTANCES = 1000, MAX_DEPTH = 12;
const SUBSCRIPTION = '/subscriptions/{subscription}';

/** Something Azure only knows after deployment, that still says which resource it comes from. */
class Later extends Unknown { constructor(source: string, readonly id: string) { super(source); } }
interface Group { name: any; location: any }
interface Item { key: number; id: string; name: any; body: () => any; value: Lazy }
interface Items { list: Item[]; unknown: boolean }
/** The values a template gets from outside, and where they are written. */
type Given = ((name: string) => any) & { place?: (name: string) => Place | undefined };
interface Child { items: Map<number, Deployment>; unknown: boolean }

const plain = (v: any): v is Record<string, any> => isKnown(v) && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Lazy);
const groupId = (g: Group) => `${SUBSCRIPTION}/resourceGroups/${textOf(g.name)}`;
/** Microsoft.Network/virtualNetworks/subnets with a/b is Microsoft.Network/virtualNetworks/a/subnets/b. */
function pathOf(type: string, name: string): string {
    const [space, ...types] = type.split('/'), names = name.split('/');
    return types.length === names.length ? [space, ...types.flatMap((t, i) => [t, names[i]])].join('/') : `${type}/${name}`;
}

// ---------- Functions ----------

const same = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);
const soft = <T extends (...a: any[]) => any>(f: T): T => Object.assign(f, { soft: true });
const ok = (args: any[]) => args.every(a => !(a instanceof Unknown) && !(a instanceof Lazy));
const merge = (a: any, b: any): any => Array.isArray(a) ? [...a, ...b.filter((x: any) => !a.some(y => same(x, y)))]
    : Object.entries(b).reduce((out: any, [k, v]) => ({ ...out, [k]: plain(v) && plain(out[k]) ? merge(out[k], v) : v }), a);

/** Functions of Bicep and ARM, by their name in lower case. One that is missing here gives an unknown value. */
const FUNCTIONS: Record<string, (...a: any[]) => any> = {
    // Names are often built from parts that are not known, so these keep the known part.
    concat: soft((...a) => a.some(Array.isArray) ? a.some(x => x instanceof Unknown) ? undefined : a.flat() : !ok(a) ? new Unknown(a.map(textOf).join(''), a.map(textOf).join('')) : a.join('')),
    format: soft((f, ...a) => {
        if (f instanceof Unknown) { return undefined; }
        const out = String(f).replace(/\{(\d+)(?::[^}]*)?\}/g, (_, n) => textOf(a[Number(n)]));
        return ok(a) ? out : new Unknown(out, out);
    }),
    tolower: soft(s => s instanceof Unknown ? new Unknown(`toLower(${s})`, s.text.toLowerCase()) : String(s).toLowerCase()),
    toupper: s => String(s).toUpperCase(),
    shallowmerge: l => Object.assign({}, ...l), union: (first, ...rest) => rest.reduce(merge, first),
    intersection: (a, ...rest) => Array.isArray(a) ? a.filter(x => rest.every(l => l.some((y: any) => same(x, y)))) : Object.fromEntries(Object.entries(a).filter(([k, v]) => rest.every(o => same(o[k], v)))),
    contains: (c, x) => Array.isArray(c) ? c.some(y => same(x, y)) : typeof c === 'string' ? c.includes(String(x)) : Object.keys(c).some(k => k.toLowerCase() === String(x).toLowerCase()),
    empty: v => v === null || v === '' || typeof v === 'object' && !entries(v).length, length: v => typeof v === 'string' ? v.length : entries(v).length,
    first: v => v[0] ?? (typeof v === 'string' ? '' : null), last: v => v[v.length - 1] ?? (typeof v === 'string' ? '' : null), skip: (v, n) => v.slice(Math.max(0, n)), take: (v, n) => v.slice(0, Math.max(0, n)),
    range: (from, n) => Array.from({ length: Math.min(MAX_INSTANCES, n) }, (_, i) => from + i), flatten: l => l.flat(), array: v => Array.isArray(v) ? v : [v], createarray: (...a) => a,
    createobject: (...a) => Object.fromEntries(a.flatMap((k, i) => i % 2 ? [] : [[k, a[i + 1]]])), items: o => Object.keys(o).sort().map(key => ({ key, value: o[key] })), objectkeys: o => Object.keys(o).sort(),
    max: (...n) => Math.max(...n.flat()), min: (...n) => Math.min(...n.flat()), add: (a, b) => a + b, sub: (a, b) => a - b, mul: (a, b) => a * b, div: (a, b) => Math.trunc(a / b), mod: (a, b) => a % b,
    int: v => Math.trunc(Number(v)), float: Number, string: v => typeof v === 'string' ? v : JSON.stringify(v), bool: v => /^(true|1)$/i.test(String(v)), json: v => JSON.parse(v),
    replace: (s, a, b) => String(s).split(a).join(b), split: (s, by) => String(s).split(Array.isArray(by) ? new RegExp(`[${by.join('').replace(/[\]\\^-]/g, '\\$&')}]`) : by), join: (l, by) => l.join(by),
    substring: (s, at, n) => String(s).substr(at, n), startswith: (s, x) => String(s).toLowerCase().startsWith(String(x).toLowerCase()), endswith: (s, x) => String(s).toLowerCase().endsWith(String(x).toLowerCase()),
    indexof: (s, x) => Array.isArray(s) ? s.findIndex(y => same(x, y)) : String(s).toLowerCase().indexOf(String(x).toLowerCase()), lastindexof: (s, x) => Array.isArray(s) ? s.map(y => same(x, y)).lastIndexOf(true) : String(s).toLowerCase().lastIndexOf(String(x).toLowerCase()),
    trim: s => String(s).trim(), padleft: (s, n, c = ' ') => String(s).padStart(n, c), base64: s => Buffer.from(s).toString('base64'), base64tostring: s => Buffer.from(s, 'base64').toString(),
    map: (l, f) => l.map((x: any, i: number) => f(x, i)), filter: (l, f) => l.filter((x: any, i: number) => f(x, i) === true), reduce: (l, from, f) => l.reduce((a: any, x: any, i: number) => f(a, x, i), from),
    sort: (l, f) => [...l].sort((a, b) => f(a, b) === true ? -1 : f(b, a) === true ? 1 : 0), toobject: (l, k, v) => Object.fromEntries(l.map((x: any) => [k(x), v ? v(x) : x])),
    mapvalues: (o, f) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)])), groupby: (l, f) => l.reduce((o: any, x: any) => { (o[f(x)] ??= []).push(x); return o; }, {}),
    cidrsubnet: (prefix, size, n) => cidr(prefix, size - Number(String(prefix).split('/')[1]), n),
    any: v => v, nameof: v => v,
    environment: () => ({ name: 'AzureCloud', resourceManager: 'https://management.azure.com/', suffixes: { storage: 'core.windows.net', sqlServerHostname: '.database.windows.net', keyvaultDns: '.vault.azure.net', acrLoginServer: '.azurecr.io' } }),
};

// ---------- Links ----------

/** Ids of everything deployed, so that a value holding an id leads back to the resource. */
class Registry {
    readonly addresses = new Map<string, string>();
    readonly resources = new Map<string, { resource: Resource; bodies: { body: any; id: string }[] }>();
    readonly items = new Map<string, Item>();
    readonly refused: string[] = [];

    /** The resource with this id, or the nearest one above it. */
    find(id: string, above = false): string | undefined {
        for (let at = id.toLowerCase(); at.includes('/'); at = at.slice(0, at.lastIndexOf('/'))) {
            if (above) { above = false; continue; }
            const found = this.addresses.get(at);
            if (found) { return found; }
        }
        return undefined;
    }

    link(): void {
        for (const { resource, bodies } of this.resources.values()) {
            const seen = new Set<string>();
            const add = (id: string, via: string, above = false) => {
                const to = this.find(id, above);
                if (!to || to === resource.address) { return; }
                const name = this.resources.get(to)!.resource.type === 'azurerm_resource_group' ? 'resource_group_name' : via;
                if (!seen.has(`${to} ${name}`)) { seen.add(`${to} ${name}`); resource.refs.push({ to, via: name }); }
            };
            const visit = (v: any, at: string[]) => {
                const via = () => (at.find(k => /acl|rule|allow|virtualNetworkSubnetId|dependsOn/i.test(k)) ?? [...at].reverse().find(k => k !== 'id') ?? 'id').replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
                if (typeof v === 'string') { if (v.startsWith(SUBSCRIPTION)) { add(v, via()); } }
                else if (v instanceof Later) { add(v.id, via()); }
                else if (v instanceof Lazy) { const id = v.get('id'); if (typeof id === 'string') { add(id, via()); } }
                else if (Array.isArray(v)) { v.forEach(x => visit(x, at)); }
                else if (plain(v)) { Object.entries(v).forEach(([k, x]) => visit(x, [...at, k])); }
            };
            for (const { body, id } of bodies) { add(id, 'parent', true); visit(body, []); }
        }
    }
}

// ---------- One template with its values ----------

/** Is this value refused by @allowed, @minValue or @maxValue? */
const breaks = (rule: Expr, v: any, scope: Scope): boolean => {
    if (rule.t !== 'call' || !isKnown(v) || typeof v === 'object') { return false; }
    const limit = rule.args[0] && evaluate(rule.args[0], scope);
    return rule.fn === 'fn:allowed' ? Array.isArray(limit) && !limit.includes(v) : rule.fn === 'fn:minvalue' ? v < limit : rule.fn === 'fn:maxvalue' && v > limit;
};

class Deployment {
    private readonly params: LazyMap;
    private readonly vars: LazyMap;
    readonly outputs: LazyMap;
    private readonly resources = new Map<ResourceDeclaration, Items>();
    private readonly modules = new Map<ModuleDeclaration, Child>();
    private readonly imported = new Map<string, any>();
    private readonly dir: string;

    constructor(
        private readonly template: Template, private readonly given: Given, private readonly group: Group, private readonly prefix: string,
        private readonly project: Project, private readonly registry: Registry, private readonly depth: number, private readonly around?: Deployment
    ) {
        this.dir = path.dirname(template.file);
        const find = <T>(m: Map<string, T>, name: string) => m.get(name) ?? [...m].find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
        this.params = new LazyMap(name => {
            const p = find(template.params, name), value = given(name), set = value !== undefined && value !== null;
            if (set || p?.fallback) {
                const v = set ? value : evaluate(p!.fallback!, this.scope);
                if (p?.rules?.some(rule => breaks(rule, v, this.scope))) { registry.refused.push(prefix + name); }
                return v;
            }
            if (!p) { return undefined; }
            // Bicep refuses to compile a module call without a required value, so what is missing there may be null.
            if (p.nullable || value === null || depth) { return null; }
            if (!depth && !project.unsetVariables.includes(name)) { project.unsetVariables.push(name); }
            return new Unknown(name);
        });
        this.vars = new LazyMap(name => { const e = find(template.vars, name); return e && evaluate(e, this.scope); });
        this.outputs = new LazyMap(name => { const e = find(template.outputs, name); return e && evaluate(e, this.scope); });
        for (const i of template.imports) { this.import(i); }
    }

    private import({ from, names, all }: Template['imports'][number]): void {
        const template = readTemplate(path.resolve(this.dir, from), this.project);
        if (!template) { return; }
        const other = new Deployment(template, () => undefined, this.group, this.prefix, this.project, this.registry, MAX_DEPTH);
        const get = (name: string) => template.functions.has(name.toLowerCase()) ? other.scope(`fn:${name.toLowerCase()}`) : other.scope(name);
        if (all) { this.imported.set(all, new LazyMap(get)); }
        for (const [here, there] of names) { this.imported.set(template.functions.has(there.toLowerCase()) ? `fn:${here.toLowerCase()}` : here, get(there)); }
    }

    readonly scope: Scope = name => {
        if (name.startsWith('fn:')) { return this.function(name.slice(3)); }
        const { template } = this;
        if (template.params.has(name)) { return this.params.get(name); }
        if (template.vars.has(name)) { return this.vars.get(name); }
        if (this.imported.has(name)) { return this.imported.get(name); }
        const resource = template.resources.find(r => r.symbol === name) ?? template.resources.find(r => r.symbol.endsWith(`::${name}`));
        if (resource) { return this.many(resource.loop, () => this.items(resource).list.map(i => [i.key, i.value])); }
        const module = template.modules.find(m => m.symbol && m.symbol === name);
        return module && this.moduleValue(module);
    };

    readonly look = (name: string): Place | undefined => {
        const { params, vars } = this.template, p = params.get(name), value = p && this.given(name), e = p ? p.fallback : vars.get(name);
        return value !== undefined && value !== null ? this.given.place?.(name) : e && this.placed(e);
    };
    private placed(e: Expr): Place { return { e, file: this.template.file, scope: this.scope, look: this.look }; }

    private many(loop: any, list: () => [number, any][]): any {
        const all = list();
        // A resource that is switched off still has an id that others may mention.
        return loop ? new LazyMap(k => all.find(([key]) => String(key) === k)?.[1]) : all[0]?.[1];
    }

    private moduleValue(m: ModuleDeclaration): any {
        const { items } = this.child(m);
        return this.many(m.loop, () => [...items].map(([key, d]) => [key, new LazyMap(k => k === 'outputs' ? d.outputs : k === 'name' ? m.symbol : undefined)]));
    }

    private function(name: string): any {
        const own = this.template.functions.get(name);
        if (own) { return soft((...args) => evaluate(own.body, n => {
            // Bicep names an argument, ARM asks for it with parameters('name').
            if (n === 'fn:parameters') { return (x: string) => args[own.params.indexOf(x)]; }
            return own.params.includes(n) ? args[own.params.indexOf(n)] : this.scope(n);
        })); }
        if (this.imported.has(`fn:${name}`)) { return this.imported.get(`fn:${name}`); }
        switch (name) {
            case 'parameters': return (n: string) => this.params.get(n);
            case 'variables': return (n: string) => this.vars.get(n);
            case 'resourcegroup': return (n?: any) => typeof n === 'string' ? groupValue({ name: n, location: undefined }) : groupValue(this.group);
            case 'subscription': return () => ({ id: SUBSCRIPTION });
            case 'resourceid': case 'extensionresourceid': return soft((...a) => this.resourceId(a, name));
            case 'subscriptionresourceid': case 'tenantresourceid': return soft((...a) => { const t = a.findIndex(x => /^[\w.]+\.[\w.]+\//.test(String(x))); return t < 0 ? undefined : `${name[0] === 's' ? SUBSCRIPTION : ''}/providers/${pathOf(a[t], a.slice(t + 1).map(textOf).join('/'))}`; });
            case 'reference': return soft((of: any, _version?: any, full?: any) => this.reference(textOf(of), full === 'Full'));
            case 'loadjsoncontent': case 'loadtextcontent': return (file: string) => { const text = fs.readFileSync(path.resolve(this.dir, file), 'utf8'); return name === 'loadtextcontent' ? text : JSON.parse(text); };
            default: return Object.prototype.hasOwnProperty.call(FUNCTIONS, name) ? FUNCTIONS[name] : undefined;
        }
    }

    private resourceId(args: any[], fn: string): string | undefined {
        const at = args.findIndex(x => typeof x === 'string' && /^[\w]+(\.[\w]+)+\/[\w/]+$/.test(x));
        if (at < 0) { return undefined; }
        const tail = `/providers/${pathOf(args[at], args.slice(at + 1).map(textOf).join('/'))}`;
        if (fn === 'extensionresourceid') { return textOf(args[0]) + tail; }
        return groupId(at ? { name: args[at - 1], location: undefined } : this.group) + tail;
    }

    /** reference('symbol') or reference(id): a deployment's outputs or a resource's properties. */
    private reference(of: string, full: boolean): any {
        const module = this.template.modules.find(m => m.symbol === of);
        const deployed = module ? this.child(module).items.get(0) : this.deployment(of);
        if (deployed) { return new LazyMap(k => k === 'outputs' ? new LazyMap(o => ({ value: deployed.outputs.get(o) })) : undefined); }
        const declared = this.template.resources.find(r => r.symbol && r.symbol === of);
        const value = declared ? this.items(declared).list[0]?.value : this.byId(of)?.value;
        return full ? value : value?.get('properties') ?? (of.startsWith('/') ? new Later('a value of another resource', of) : undefined);
    }
    private byId(id: string): Item | undefined { return this.allItems().find(i => i.id.toLowerCase() === id.toLowerCase() || i.id.toLowerCase().endsWith(`/${id.toLowerCase()}`)); }
    private allItems(): Item[] { return [...this.template.resources.flatMap(r => this.items(r).list), ...this.around?.allItems() ?? []]; }
    private deployment(id: string): Deployment | undefined {
        for (const m of this.template.modules) {
            const loop = this.loop(m);
            for (const { key, scope } of loop.list) {
                const name = textOf(this.field(m, 'name', scope));
                if (name && id.toLowerCase().endsWith(name.toLowerCase()) && (id.length === name.length || id[id.length - name.length - 1] === '/')) { return this.child(m).items.get(key); }
            }
        }
        return undefined;
    }

    /** One entry per loop step, without the steps whose condition is false. */
    private loop(d: Declared): { list: { key: number; scope: Scope }[]; unknown: boolean } {
        const over = d.loop && evaluate(d.loop.over, this.scope);
        let unknown = !!d.loop && !Array.isArray(over);
        const steps: any[] = !d.loop ? [undefined] : unknown ? [new Unknown('one of a list that is not known')] : over.slice(0, MAX_INSTANCES);
        const list = steps.map((value, key) => {
            const own = new Map<string, any>([['copy:', key]]);
            if (d.loop?.item) { own.set(d.loop.item, value); }
            if (d.loop?.index) { own.set(d.loop.index, key); }
            return { key, scope: (d.loop ? n => own.has(n) ? own.get(n) : this.scope(n) : this.scope) as Scope };
        }).filter(({ scope }) => {
            const keep = d.condition ? evaluate(d.condition, scope) : true;
            if (!isKnown(keep)) { unknown = true; return true; }
            return keep !== false;
        });
        return { list, unknown };
    }

    private field(d: Declared, name: string, scope: Scope): any {
        if (d.body.t === 'obj') {
            const item = d.body.items.find(([k]) => k.t === 'lit' && k.v === name);
            return item && evaluate(item[1], scope);
        }
        const body = evaluate(d.body, scope);
        return plain(body) ? body[name] : undefined;
    }

    private items(d: ResourceDeclaration): Items {
        const done = this.resources.get(d);
        if (done) { return done; }
        const { list, unknown } = this.loop(d);
        const steps = list.length || d.loop ? list : [{ key: -1, scope: this.scope }]; // switched off, but it has an id
        const items: Items = { unknown, list: [] };
        this.resources.set(d, items);
        for (const { key, scope } of steps) { items.list.push(this.item(d, key, scope)); }
        return items;
    }

    private item(d: ResourceDeclaration, key: number, scope: Scope): Item {
        const own = this.field(d, 'name', scope);
        const above = d.inside ? this.items(this.template.resources.find(r => r.symbol === d.inside)!).list[0]?.value : this.field(d, 'parent', scope);
        const on = this.field(d, 'scope', scope);
        let id: string, name = own;
        if (above instanceof Lazy) {
            const [n, parent] = [textOf(own), above.get('id')];
            id = `${parent}/${d.type.split('/').pop()}/${n}`;
            const full = `${textOf(above.get('name'))}/${n}`;
            name = isKnown(own) && isKnown(above.get('name')) ? full : new Unknown(full, full);
        } else if (/^microsoft\.resources\/resourcegroups$/i.test(d.type)) { id = `${SUBSCRIPTION}/resourceGroups/${textOf(own)}`; }
        else {
            const target = on instanceof Lazy || plain(on) ? (on as any).get?.('id') ?? (on as any).id : on;
            id = `${typeof target === 'string' && target ? target.startsWith('/') ? target : `${groupId(this.group)}/providers/${pathOf(target.split('/').slice(0, -1).join('/'), target.split('/').pop()!)}` : groupId(this.group)}/providers/${pathOf(d.type, textOf(name))}`;
        }
        let body: any;
        const read = () => body ??= { ...evaluate(d.body, scope), name };
        const value = new LazyMap(k => {
            if (k === 'id') { return id; }
            if (k === 'name') { return this.template.file.endsWith('.bicep') ? own : name; }
            if (k === 'type') { return d.type; }
            const v = this.field(d, k, scope);
            if (k === 'properties' || k === 'identity') { return live(v, `${d.symbol || textOf(name)}.${k}`, id); }
            return v === undefined && k !== 'tags' ? new Later(`${d.symbol || textOf(name)}.${k}`, id) : v;
        });
        const item = { key, id, name, body: read, value };
        if (this.registry.items.size < 20000) { this.registry.items.set(id.toLowerCase(), item); }
        return item;
    }

    private child(m: ModuleDeclaration): Child {
        const done = this.modules.get(m);
        if (done) { return done; }
        const child: Child = { items: new Map(), unknown: false };
        this.modules.set(m, child);
        const file = m.template ? undefined : moduleFile(this.dir, m.source);
        const template = this.depth >= MAX_DEPTH ? undefined : m.template ?? (file && readTemplate(file, this.project));
        const name = m.symbol || textOf(this.field(m, 'name', this.scope));
        this.project.modules.push({ name: `${this.prefix}${name}`, source: m.source || 'a linked template', resolved: !!template });
        if (!template) { return child; }
        const { list, unknown } = this.loop(m);
        child.unknown = unknown;
        for (const { key, scope } of list) {
            const params = new LazyMap(() => this.field(m, 'params', scope));
            const given: Given = (k: string) => { const p = params.get(''); if (!plain(p)) { return undefined; } const hit = k in p ? k : Object.keys(p).find(x => x.toLowerCase() === k.toLowerCase()); return hit === undefined ? undefined : p[hit]; };
            given.place = k => { const e = itemOf(itemOf(m.body, 'params'), k); return e && { ...this.placed(e), scope }; };
            child.items.set(key, m.outer ? new Outer(template, this, scope, this.groupFor(m, scope), `${this.prefix}${name}.`, this.project, this.registry, this.depth + 1)
                : new Deployment(template, given, this.groupFor(m, scope), `${this.prefix}${name}.`, this.project, this.registry, this.depth + 1, this));
        }
        return child;
    }

    /** The resource group a module goes to: scope in Bicep, resourceGroup in ARM. */
    private groupFor(m: ModuleDeclaration, scope: Scope): Group {
        const name = this.field(m, 'resourceGroup', scope);
        if (name !== undefined) {
            const declared = this.allItems().find(i => i.id.toLowerCase() === groupId({ name, location: undefined }).toLowerCase());
            return { name, location: declared?.value.get('location') };
        }
        const on = this.field(m, 'scope', scope);
        const get = (k: string) => on instanceof Lazy ? on.get(k) : on[k];
        return (on instanceof Lazy || plain(on)) && get('name') !== undefined ? { name: get('name'), location: get('location') } : this.group;
    }

    collect(unknown = false): void {
        for (const d of this.template.resources) {
            if (d.existing) { this.items(d); continue; }
            const { list, unknown: open } = this.items(d);
            for (const item of list) { this.add(d.type, item.id, item.key < 0 ? undefined : item.body(), d.symbol || `${d.type.split('/').pop()}/${textOf(item.name)}`, d.line, unknown || open, d.head, this.placed(d.body)); }
        }
        for (const m of this.template.modules) { const c = this.child(m); c.items.forEach(d => d.collect(unknown || c.unknown)); }
    }

    /** `body` is undefined for a resource whose condition is false. */
    private add(type: string, id: string, body: any, symbol: string, line: number, countUnknown: boolean, head?: string, code?: Place): void {
        const address = this.prefix + symbol.replace(/::/g, '.');
        const { registry, project } = this;
        registry.addresses.set(id.toLowerCase(), address);
        const what = describe(type, body ?? {});
        let entry = registry.resources.get(address);
        if (!entry) {
            const resource: Resource = { address, type: what.type, name: symbol.replace(/\/.*\{.*$/, ''), file: path.relative(project.dir, this.template.file), line, instances: [], countUnknown, refs: [], code: head ? code : undefined };
            registry.resources.set(address, entry = { resource, bodies: [] });
            project.resources.push(resource);
        }
        if (!body) { return; }
        const { name, location } = this.group;
        const inGroup = !/^microsoft\.(resources\/resourcegroups|authorization\/|management\/)/i.test(type) && isKnown(name);
        // A part has no region in the code; its parent or its resource group has.
        const attrs: Attrs = { ...what.attrs, ...(inGroup ? { resource_group_name: name } : {}) };
        if (attrs.location === undefined && isKnown(location) && inGroup && !type.slice(type.indexOf('/') + 1).includes('/')) { attrs.location = location; }
        entry.resource.instances.push({ key: entry.resource.instances.length, attrs, notes: what.notes, arm: head ? { type, head, body } : undefined });
        entry.bodies.push({ body, id });
        this.inline(type, id, body, symbol, line, countUnknown, head ? code : undefined);
    }

    private inline(type: string, id: string, body: any, symbol: string, line: number, countUnknown: boolean, code?: Place): void {
        for (const [key, childType] of INLINE[type.toLowerCase()] ?? []) {
            const parts = plain(body.properties) ? body.properties[key] : undefined;
            if (!Array.isArray(parts)) { continue; }
            // The first node pool is part of the cluster itself.
            for (const part of childType === 'agentPools' ? parts.slice(1) : parts) {
                if (!plain(part)) { continue; }
                const name = textOf(part.name ?? key), child = `${id}/${childType}/${name}`;
                if (this.registry.items.has(child.toLowerCase())) { continue; }
                this.add(`${type}/${childType}`, child, childType === 'agentPools' ? { name: part.name, properties: part } : part, `${symbol}.${name}`, line, countUnknown,
                    code && childType === 'agentPools' ? `{ // ${name}, in ${key} of ${symbol.split('::').pop()}` : undefined, code);
            }
            if (childType !== 'agentPools') { body.properties = { ...body.properties, [key]: undefined }; }
        }
        // In Terraform a subnet and its security group are tied by a resource; the map and the checks look for it.
        if (/\/subnets$/i.test(type) && plain(body.properties)) {
            for (const [key, tie] of [['networkSecurityGroup', 'network_security_group'], ['routeTable', 'route_table'], ['natGateway', 'nat_gateway']]) {
                const to = body.properties[key];
                if (!plain(to) || !isKnown(to.id)) { continue; }
                const resource: Resource = { address: `${this.prefix}${symbol}.${key}`, type: `azurerm_subnet_${tie}_association`, name: key, file: path.relative(this.project.dir, this.template.file), line, instances: [{ attrs: {} }], countUnknown: false, refs: [] };
                if (this.registry.resources.has(resource.address)) { continue; }
                this.registry.resources.set(resource.address, { resource, bodies: [{ body: { subnet: id, [key]: to.id }, id: '' }] });
                this.project.resources.push(resource);
            }
        }
    }
}

/** A nested ARM template without "inner" scope: its expressions see the parameters and variables around it. */
class Outer extends Deployment {
    constructor(template: Template, parent: Deployment, scope: Scope, group: Group, prefix: string, project: Project, registry: Registry, depth: number) {
        super(template, () => undefined, group, prefix, project, registry, depth, parent);
        const own = this.scope;
        const outer: Scope = n => /^fn:(parameters|variables)$|^copy:/.test(n) ? scope(n) : own(n);
        Object.defineProperty(this, 'scope', { value: outer });
    }
}

const groupValue = (g: Group) => ({ id: groupId(g), name: g.name, location: g.location ?? new Unknown('resourceGroup().location') });

/** What a resource says about itself in the code; the rest is known after deployment. */
function live(v: any, at: string, id: string): any {
    if (v instanceof Unknown) { return new Later(at, id); }
    if (Array.isArray(v)) {
        const part = at.split('.').pop();
        return v.map((x, i) => plain(x) && x.id === undefined && isKnown(x.name) ? live({ ...x, id: `${id}/${part}/${x.name}` }, `${at}[${i}]`, id) : x);
    }
    if (v !== undefined && !plain(v)) { return v; }
    return new LazyMap(k => k === 'id' && !v?.id ? undefined : v?.[k] === undefined ? new Later(`${at}.${k}`, id) : live(v[k], `${at}.${k}`, id));
}

// ---------- Files ----------

/** A module on disk, or one from a registry that Bicep has already downloaded to this computer. */
function moduleFile(dir: string, source: string): string | undefined {
    const registry = /^br(?:\/public:|:mcr\.microsoft\.com\/bicep\/)(.+):([^:]+)$/.exec(source), other = /^br:([^/]+)\/(.+):([^:]+)$/.exec(source);
    const [host, name, version] = registry ? ['mcr.microsoft.com', `bicep/${registry[1]}`, registry[2]] : other ? other.slice(1) : [];
    const file = host ? path.join(os.homedir(), '.bicep', 'br', host, name.replace(/\//g, '$'), `${version}$`, 'main.json') : /^(br|ts)[:/]/.test(source) || !source ? '' : path.resolve(dir, source);
    return file && fs.existsSync(file) ? file : undefined;
}

function readTemplate(file: string, project: Project): Template | undefined {
    try {
        const src = readCode(file);
        return file.endsWith('.bicep') ? parseBicep(src, file) : parseArm(src, file);
    } catch (e: any) {
        const name = path.relative(project.dir, file);
        if (!project.problems.some(p => p.file === name)) { project.problems.push({ file: name, message: e.message }); }
        return undefined;
    }
}

/** Values from a .bicepparam or a parameter file in JSON. */
function parameters(file: string, project: Project, registry: Registry): Given {
    try {
        const src = readCode(file);
        if (!file.endsWith('.bicepparam')) {
            const values = new Map(parseArmParams(src)), nothing = () => undefined;
            const place = (name: string) => { const e = itemOf(itemOf(itemOf(parseValue(src), 'parameters'), name), 'value'); return e && { e, file, scope: nothing, look: nothing }; };
            return Object.assign((name: string) => values.get(name), { place });
        }
        const template = parseBicep(src, file);
        const own = new Deployment(template, () => undefined, { name: undefined, location: undefined }, '', { ...project, unsetVariables: [] }, registry, 1);
        return Object.assign((name: string) => template.params.has(name) ? own.scope(name) : undefined, { place: own.look });
    } catch (e: any) {
        project.problems.push({ file: path.basename(file), message: e.message });
        return () => undefined;
    }
}

export function loadDeployment(file: string, paramFile?: string): Project {
    const dir = path.dirname(file), registry = new Registry();
    const project: Project = {
        language: file.endsWith('.bicep') ? 'bicep' : 'arm', title: path.basename(file), dir, resources: [], modules: [], problems: [], unsetVariables: [], providers: [], varFiles: [], refused: () => registry.refused,
    };
    const given = paramFile ? parameters(path.join(dir, paramFile), project, registry) : () => undefined;
    if (paramFile) { project.varFiles.push(paramFile); }
    const template = readTemplate(file, project);
    if (!template) { return project; }
    const root = new Deployment(template, given, { name: new Unknown('resourceGroup().name'), location: undefined }, '', project, registry, 0);
    root.collect();
    registry.link();
    return project;
}

/** Parameter files next to a template that belong to it. */
export function parameterFiles(file: string): string[] {
    const dir = path.dirname(file), base = path.basename(file).replace(/\.\w+$/, '');
    return fs.readdirSync(dir).filter(name => {
        if (name.endsWith('.bicepparam')) {
            const using = /^\s*using\s+'([^']+)'/m.exec(fs.readFileSync(path.join(dir, name), 'utf8'))?.[1];
            return !!using && path.resolve(dir, using) === file;
        }
        return /param/i.test(name) && name.endsWith('.json') && (name.startsWith(base) || /^(azuredeploy\.)?param/i.test(name)) && /deploymentParameters\.json/i.test(head(path.join(dir, name)));
    }).sort();
}

export function head(file: string): string {
    const fd = fs.openSync(file, 'r');
    try { const buffer = Buffer.alloc(600); return buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, 600, 0)); } finally { fs.closeSync(fd); }
}
