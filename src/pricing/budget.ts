/**
 * Fits a project in a monthly budget with the smallest loss of capacity.
 * It works with the built-in price list only, so nothing about the project or the budget is sent anywhere.
 * First it looks at sizes alone. Only when those do not reach the budget it also gives things up, such as a standby
 * server, and says so. Firewalls and the space for data are never touched.
 */
import { Unknown } from '../hcl';
import { Attrs, Project, Resource, known, list, regionOf } from '../terraform';
import { Estimate, Reserved, ResourceCost, Usage, homeRegion, price, savings, term } from './estimate';
import { PriceBook, PriceBookOptions } from './priceBook';

/** What the user asked for. `keep` holds the addresses that must stay as they are; with `up`, standby servers and extra copies are never cut. */
export interface Budget { amount: number; currency: string; keep: string[]; up?: boolean }
export interface Set { path: string; to: any }
interface Option {
    sets: Set[];
    /** How often the capacity is halved: 0 is about the same capacity. */
    halved: number;
    what?: string;
    /** What gets lost besides capacity. */
    risk?: string;
    /** The same in a few words, for "You lose: ...". */
    loses?: string;
    /** The project can go down more easily. */
    down?: boolean;
    /** Extra weight for what should come last. */
    last?: number;
}
export interface Change { address: string; sets: (Set & { from: any })[]; halved: number; what: string[]; risks: string[]; loses: string[]; last: number; saving: number; /** Nothing is left that costs a fixed amount: the rest is billed by use. */ byUse: boolean; /** Reserved for this many years. */ term?: number; /** What it costs after the change, with the built-in prices. */ cost?: ResourceCost }
/** One way to run the project. Without changes it is what the code says now. */
export interface Setup {
    id: 'now' | 'budget' | 'same' | 'sizes' | 'cheapest' | 'reserved1' | 'reserved3' | 'both1' | 'both3';
    after: number; fits: boolean; changes: Change[];
    /** What still costs the most after the changes, biggest first. */
    left: { address: string; monthly: number }[];
}
/** The setup that suits the budget best, and all setups to choose from: what there is now first, then from dear to cheap. */
export interface Plan extends Setup { budget: number; before: number; asOf: string; approximate: boolean; setups: Setup[]; /** Per resource, everything that can change. */ choices: Change[][] }
/** The plan with another setup chosen; what there is now when that setup is not offered. */
export const choose = (plan: Plan, id: string): Plan => ({ ...plan, ...plan.setups.find(s => s.id === id) ?? plan.setups[0] });

type Size = { to: string | number; halved: number } & Pick<Option, 'what' | 'risk' | 'loses' | 'down'>;
/** One thing that can change about a resource, apart from the others. */
type Lever = (attrs: Attrs, r: Resource, all: Map<string, Resource>) => Option[];

/** Without giving anything up, no resource goes below a quarter of its capacity. */
const MODEST = 2;
const read = (attrs: Attrs, path: string): any => path.split('.').reduce((v, k) => list(v)[0]?.[k], attrs as any);
function write(attrs: Attrs, [key, ...rest]: string[], value: any): Attrs {
    const now = attrs[key];
    return { ...attrs, [key]: !rest.length ? value : Array.isArray(now) ? [write(now[0], rest, value), ...now.slice(1)] : write(now ?? {}, rest, value) };
}
const word = (attrs: Attrs, path: string) => String(known(read(attrs, path)) ?? '');
/** A lever that sets one attribute to another size. */
const sized = (path: string, sizes: (current: string, attrs: Attrs) => Size[]): Lever => attrs =>
    word(attrs, path) ? sizes(word(attrs, path), attrs).map(({ to, ...o }) => ({ ...o, sets: [{ path, to }] })) : [];

const below = (ladder: string[], current: string): Size[] => {
    const at = ladder.findIndex(x => x.toLowerCase() === current.toLowerCase());
    return at < 0 ? [] : ladder.slice(0, at).reverse().map((to, i) => ({ to, halved: i + 1 }));
};
const halves = (n: number, allowed: (n: number) => boolean): { to: number; halved: number }[] =>
    [1, 2, 3, 4, 5].map(halved => ({ to: n / 2 ** halved, halved })).filter(x => allowed(x.to));
const oneOf = (...sizes: number[]) => (n: number) => sizes.includes(n);
const whole = (least: number, step = 1) => (n: number) => n >= least && n % step === 0;

const BURSTABLE = { risk: 'Burstable: full speed only for short periods', loses: 'constant full speed' };
/** Only families where the number in the name is the number of vCPUs, and memory shrinks along with it. */
function machine(current: string): Size[] {
    const m = /^(Standard_)([DEFB])(\d+)([a-z]*)(?:_v(\d+))?$/i.exec(current);
    if (!m) { return []; }
    const [, prefix, family, cpus, extra, version] = m, v = Number(version ?? 1), f = family.toUpperCase();
    if (/[DE]/.test(f) && v < 3 || f === 'B' && v === 1 && !/^ms$/i.test(extra)) { return []; }
    const name = (n: number, more = extra) => `${prefix}${family}${n}${more}${version ? `_v${version}` : ''}`;
    const sizes = [{ to: Number(cpus), halved: 0 }, ...halves(Number(cpus), oneOf(2, 4, 8, 16, 32, 48))];
    return sizes.flatMap(({ to: n, halved }) => [
        ...(halved ? [{ to: name(n), halved }] : []),
        ...(/[DE]/.test(f) && v >= 5 && /^d?s$/i.test(extra) ? [{ to: name(n, `a${extra}`), halved, what: 'AMD instead of Intel' }] : []),
        // The same vCPUs and memory as a D size. Arm sizes (with a p) need other software, so they stay.
        ...(f === 'D' && /^a?d?s$/i.test(extra) && [2, 4, 8, 16].includes(n) ? [{ to: `Standard_B${n}as_v2`, halved, ...BURSTABLE }] : []),
        ...(f === 'D' && /^a?d?s$/i.test(extra) && n === 2 ? [{ to: 'Standard_B2als_v2', halved: halved + 1, ...BURSTABLE }] : []),
    ]);
}
function flexible(current: string): Size[] {
    const small = ['B1ms', 'B2s', 'B2ms', 'B4ms', 'B8ms', 'B16ms'].map(s => `B_Standard_${s}`);
    const m = /^(GP|MO)_(Standard_([DE])(\d+).*)$/i.exec(current);
    if (!m) { return below(small, current); }
    const cores = Number(m[4]), at = small.indexOf(`B_Standard_B${cores}ms`);
    return [
        ...machine(m[2]).filter(x => !x.risk).map(x => ({ ...x, to: `${m[1]}_${x.to}` })),
        // Burstable servers have half the memory of an E size with as many cores.
        ...small.slice(0, at + 1).reverse().map((to, i) => ({ to, halved: i + (/e/i.test(m[3]) ? 1 : 0), ...BURSTABLE })),
    ];
}
function appPlan(current: string): Size[] {
    const m = /^(EP|[BSPI])(\d)(m?v\d)?$/i.exec(current);
    if (!m) { return []; }
    const [, family, digit, version = ''] = m, f = family.toUpperCase(), old = f === 'S' || f === 'P' && /^v2$/i.test(version), modern = f === 'P' && /^v[34]$/i.test(version);
    // S1 to S3 and P1v2 to P3v2 have as many cores as P0v3 to P2v3, and B1 to B3.
    const n = Number(digit), basic = old ? n : modern ? n + 1 : 0;
    return [0, 1, 2, 3].flatMap(halved => [
        ...(halved && n - halved >= (modern ? 0 : 1) ? [{ to: `${family}${n - halved}${version}`, halved }] : []),
        ...(old && n - halved >= 1 ? [{ to: `P${n - halved - 1}v3`, halved, what: 'Newer Premium v3 plan with more memory' }] : []),
        ...(basic - halved >= 1 && basic - halved <= 3 ? [{ to: `B${basic - halved}`, halved, risk: 'Basic plan: no autoscaling and no deployment slots', loses: 'autoscaling and deployment slots' }] : []),
    ]);
}
/** Azure refuses a size that cannot hold the storage the code asks for. */
const holds = (gb: any, max: number) => !(gb instanceof Unknown) && Number(gb ?? 0) <= max;
const DTUS: [string, number][] = [['S0', 10], ['S1', 20], ['S2', 50], ['S3', 100], ['S4', 200], ['S6', 400], ['S7', 800], ['S9', 1600], ['S12', 3000]];
const sql: Lever = attrs => {
    const current = word(attrs, 'sku_name'), gb = attrs.max_size_gb;
    const to = (sku: string, halved: number, more: Partial<Option> = {}): Option => ({ sets: [{ path: 'sku_name', to: sku }], halved, ...more });
    const dtu = [...below(DTUS.map(([s]) => s), current), ...below(['P1', 'P2', 'P4', 'P6'], current)];
    if (dtu.length) { return dtu.filter(x => !/^S[012]$/.test(String(x.to)) || holds(gb, 250)).map(x => to(String(x.to), x.halved)); }
    const m = /^(GP|BC|HS)_Gen5_(\d+)$/i.exec(current);
    if (!m) { return []; }
    const model = m[1].toUpperCase(), cores = Number(m[2]), fits = model === 'HS' || holds(gb, 1024);
    const out = fits ? halves(cores, oneOf(2, 4, 8, 16, 20, 40)).map(x => to(`${m[1]}_Gen5_${x.to}`, x.halved)) : [];
    if (model === 'BC' && fits) { [{ to: cores, halved: 0 }, ...halves(cores, oneOf(2, 4, 8, 16, 20, 40))].forEach(x => out.push(to(`GP_Gen5_${x.to}`, x.halved, { risk: 'General Purpose: slower storage, a failover takes longer', loses: 'fast storage and failover', down: true }))); }
    if (model === 'GP' && holds(gb, 250) && !attrs.zone_redundant) {
        // Microsoft's rule for moving between the two: 100 DTU of the Standard tier is about one vCore.
        for (const [sku, dtus] of DTUS) {
            const halved = Math.round(Math.log2(cores * 100 / dtus));
            if (halved < 0) { continue; }
            const sets: Set[] = [{ path: 'sku_name', to: sku }];
            // 250 GB is included, and not every number of GB is a valid size here.
            if (attrs.max_size_gb !== undefined) { sets.push({ path: 'max_size_gb', to: 250 }); }
            if (known(attrs.license_type)) { sets.push({ path: 'license_type', to: undefined }); }
            out.push({ sets, halved, what: `Standard tier, ${dtus} DTU` });
        }
    }
    return out;
};
const copies = (path: string): Lever => attrs => {
    const n = Number(known(read(attrs, path)));
    return n > 1 && n <= 100 ? [...new Set([Math.ceil(n / 2), 1])].map(to => ({ sets: [{ path, to }], halved: Math.ceil(Math.log2(n / to)), risk: to === 1 ? 'One copy: it is down when that one fails or restarts' : 'Fewer copies to take over when one fails', loses: 'extra copies', down: true })) : [];
};
const scales = (attrs: Attrs, at = '') => ['auto_scaling_enabled', 'enable_auto_scaling'].some(k => word(attrs, at + k) === 'true');
/** One container, with the memory halved along with the processor. */
const container = (at: string, least: number): Lever => attrs => {
    const all = list(read(attrs, at)), cpu = Number(known(all[0]?.cpu)), memory = String(known(all[0]?.memory) ?? ''), gib = parseFloat(memory);
    if (all.length !== 1 || !(cpu > 0) || !(gib > 0)) { return []; }
    return halves(cpu, whole(least, least)).filter(x => gib / 2 ** x.halved >= 0.5)
        .map(x => ({ sets: [{ path: `${at}.cpu`, to: x.to }, { path: `${at}.memory`, to: /gi$/i.test(memory) ? `${gib / 2 ** x.halved}Gi` : gib / 2 ** x.halved }], halved: x.halved }));
};
const reaches = (type: RegExp, r: Resource, all: Map<string, Resource>) => [...all.values()].some(x => type.test(x.type) && x.refs.some(y => y.to === r.address));
const slower = (path: string): Lever => sized(path, current => /^Premium_(LRS|ZRS)$/i.test(current) ? [{ to: current.replace(/^Premium/i, 'StandardSSD'), halved: 1, risk: 'Standard SSD: a slower disk of the same size', loses: 'disk speed' }] : []);

const LEVERS: [type: RegExp, ...levers: Lever[]][] = [
    [/^(linux|windows)_virtual_machine$/, sized('size', machine), slower('os_disk.storage_account_type')],
    [/^virtual_machine$/, sized('vm_size', machine)],
    [/^(linux|windows)_virtual_machine_scale_set$/, sized('sku', machine), copies('instances'), slower('os_disk.storage_account_type')],
    [/^orchestrated_virtual_machine_scale_set$/, sized('sku_name', machine), copies('instances')],
    [/^virtual_machine_scale_set$/, sized('sku.name', machine), copies('sku.capacity')],
    [/^kubernetes_cluster$/, sized('default_node_pool.vm_size', machine), (a, r, all) => scales(a, 'default_node_pool.') ? [] : copies('default_node_pool.node_count')(a, r, all),
        sized('sku_tier', tier => tier === 'Standard' ? [{ to: 'Free', halved: 0, risk: 'Free tier: no uptime guarantee for the control plane', loses: 'the uptime guarantee', down: true }] : [])],
    [/^kubernetes_cluster_node_pool$/, sized('vm_size', machine), (a, r, all) => scales(a) ? [] : copies('node_count')(a, r, all)],
    [/^service_plan$/, (a, r, all) => sized('sku_name', appPlan)(a, r, all).filter(o => !/^B/.test(o.sets[0].to) || !o.risk || ![...all.values()].some(x => /_slot$/.test(x.type)) && word(a, 'zone_balancing_enabled') !== 'true'), copies('worker_count')],
    [/^container_app$/, container('template.container', 0.25), a => Number(known(read(a, 'template.min_replicas'))) >= 1 && a.ingress
        ? [{ sets: [{ path: 'template.min_replicas', to: 0 }], halved: 0, last: 10, risk: 'Stops when nobody uses it: the first visitor waits for the start, and busy seconds are billed on top', loses: 'an instant first answer', down: true }] : []],
    [/^container_group$/, container('container', 0.5)],
    [/^container_registry$/, (a, r, all) => !list(a.georeplications).length && !reaches(/private_endpoint$|_replication$/, r, all) && !a.network_rule_set && word(a, 'public_network_access_enabled') !== 'false'
        ? sized('sku', sku => below(['Basic', 'Standard', 'Premium'], sku).map(x => ({ ...x, risk: sku === 'Premium' ? 'No private access, and less space included' : 'Less space included', loses: sku === 'Premium' ? 'private access' : 'included space' })))(a, r, all) : []],
    [/^(postgresql|mysql)_flexible_server$/, sized('sku_name', flexible), a => a.high_availability && !(a.high_availability instanceof Unknown) ? [{ sets: [{ path: 'high_availability', to: undefined }], halved: 0, risk: 'No standby server: the database is down when its server fails', loses: 'the standby server', down: true }] : []],
    [/^mssql_database$/, sql],
    [/^mssql_managed_instance$/, sized('vcores', (n, a) => holds(a.storage_size_in_gb, 1024) ? halves(Number(n), oneOf(4, 8, 16, 32, 40)) : [])],
    // C0 is left out: Azure does not scale down to it.
    [/^redis_cache$/, sized('capacity', current => below(['1', '2', '3', '4', '5', '6'], current).map(x => ({ ...x, to: Number(x.to) }))),
        sized('sku_name', tier => tier === 'Standard' ? [{ to: 'Basic', halved: 0, risk: 'No second copy: the cache is empty after a restart. Needs a new cache', loses: 'the second copy of the cache', down: true }] : [])],
    [/^servicebus_namespace$/, sized('capacity', n => halves(Number(n), whole(1))), (a, r, all) => word(a, 'sku') === 'Premium' && !reaches(/private_endpoint$/, r, all) && !a.network_rule_set
        ? [{ sets: [{ path: 'sku', to: 'Standard' }, { path: 'capacity', to: undefined }], halved: 2, risk: 'Standard tier: shared machines, messages up to 256 KB. Needs a new namespace', loses: 'machines of your own' }] : []],
    [/^eventhub_namespace$/, sized('capacity', n => halves(Number(n), whole(1)))],
    [/^application_gateway$/, (a, r, all) => a.autoscale_configuration ? [] : copies('sku.capacity')(a, r, all)],
    [/^cosmosdb_/, sized('throughput', n => halves(Number(n), whole(400, 100))), sized('autoscale_settings.max_throughput', n => halves(Number(n), whole(1000, 1000)))],
    // A disk keeps its size, because Azure cannot shrink one.
    [/^managed_disk$/, slower('storage_account_type')],
];

type Combined = Omit<Change, 'address' | 'saving' | 'byUse' | 'term' | 'cost'>;
export const apply = (attrs: Attrs, sets: Set[]) => sets.reduce((a, s) => write(a, s.path.split('.'), s.to), attrs);
export const resized = (r: Resource, change?: { sets: Set[] }): Resource => change ? { ...r, instances: r.instances.map(i => ({ ...i, attrs: apply(i.attrs, change.sets) })) } : r;
const CAPACITY = ['About the same capacity', 'About half the capacity', 'About a quarter of the capacity', 'About an eighth of the capacity', 'About 1/16 of the capacity'];
export const capacity = (change: Change) => CAPACITY[change.halved] ?? 'A small part of the capacity';
const loss = (o: Combined) => o.halved ** 2 + 2 * o.risks.length + o.last;

/** Every combination of what can change about a resource. */
function options(r: Resource, all: Map<string, Resource>, up = false): Combined[] {
    const [, ...levers] = LEVERS.find(([type]) => type.test(r.type.replace(/^azurerm_/, ''))) ?? [/$/];
    const each = r.instances.map(i => levers.map(lever => lever(i.attrs, r, all).filter(o => !(up && o.down))));
    // shortcut: copies made with for_each in different sizes are left alone, until a change can name one copy.
    if (!each.length || new Set(each.map(x => JSON.stringify(x))).size > 1) { return []; }
    const { attrs } = r.instances[0];
    let out: Combined[] = [{ sets: [], halved: 0, what: [], risks: [], loses: [], last: 0 }];
    for (const found of each[0]) {
        out = out.flatMap(o => [o, ...found.map(x => ({
            sets: [...o.sets.filter(s => !x.sets.some(y => y.path === s.path)), ...x.sets.map(s => ({ ...s, from: known(read(attrs, s.path)) }))],
            halved: o.halved + x.halved, what: [...o.what, ...(x.what ? [x.what] : [])], risks: [...o.risks, ...(x.risk ? [x.risk] : [])], loses: [...o.loses, ...(x.loses ? [x.loses] : [])], last: o.last + (x.last ?? 0)
        }))]);
    }
    // A burstable server cannot have a standby.
    return out.slice(1).filter(o => { const a = apply(attrs, o.sets); return !(/_flexible_server$/.test(r.type) && /^B_/i.test(word(a, 'sku_name')) && a.high_availability); });
}

interface Best { cost: number; change?: Change; rest?: Best }
/** The cheapest set of changes for each amount of loss, least loss first. Halving one thing twice counts as four halvings, so cuts are spread out. */
function search(start: number, choices: Change[][]): Best[] {
    let found: (Best | undefined)[] = [{ cost: start }];
    for (const changes of choices) {
        const next = [...found];
        for (const change of changes) {
            const more = loss(change);
            found.forEach((rest, at) => {
                if (rest && rest.cost - change.saving < (next[at + more]?.cost ?? Infinity)) { next[at + more] = { cost: rest.cost - change.saving, change, rest }; }
            });
        }
        found = next;
    }
    return found.filter((b): b is Best => !!b);
}
/** Sizes alone when those reach the budget. Else what loses the least, or else the cheapest there is. */
function best(start: number, choices: Change[][], budget: number) {
    const fits = (b: Best) => b.cost <= budget + 0.005;
    const sizes = search(start, choices.map(c => c.filter(x => !x.risks.length && x.halved <= MODEST))), cuts = search(start, choices);
    return { sizes, cuts, chosen: sizes.find(fits) ?? cuts.find(fits) ?? cheapestOf(cuts) };
}
function changesOf(from: Best): Change[] {
    const changes: Change[] = [];
    for (let at: Best | undefined = from; at; at = at.rest) { if (at.change) { changes.push(at.change); } }
    return changes.sort((a, b) => b.saving - a.saving);
}
const cheapestOf = (plans: Best[]) => plans.reduce((a, b) => b.cost < a.cost - 0.005 ? b : a);

const leftOf = (estimate: Estimate, changes: Change[]) => [...estimate.resources.values()].map(c => ({ address: c.address, monthly: c.monthly - (changes.find(x => x.address === c.address)?.saving ?? 0) }))
    .filter(x => x.monthly >= 0.005).sort((a, b) => b.monthly - a.monthly);

const setupOf = (id: Setup['id'], after: number, changes: Change[], estimate: Estimate, budget: number): Setup => ({ id, after, fits: after <= budget + 0.005, changes, left: leftOf(estimate, changes) });

/** The costs after a change, at the prices of today and in the region where the resource really is. */
function changedCost({ cost, saving }: Change, now: ResourceCost): ResourceCost {
    const monthly = now.monthly - saving, factor = monthly / cost!.monthly;
    return { ...cost!, monthly, lines: cost!.lines.map(l => ({ ...l, monthly: l.monthly * factor, row: { ...l.row, region: l.row.region === cost!.region ? now.region : l.row.region } })) };
}

/** Adds setups with a reservation: the sizes of now, and the best for the budget when everything that can be is reserved. Their prices come later than the plan, and never from the built-in list.
 * shortcut: of two sizes that lose the same, the plan kept the one with the lowest normal price; with a reservation the other one could be a little cheaper. */
export async function withReserved(plan: Plan, estimate: Estimate, offers: Reserved[], prices: PriceBookOptions): Promise<Plan> {
    const saves = offers.length && plan.choices.length ? await savings(prices, true) : undefined, added: Setup[] = [];
    const reserve = (c: Change, years: 1 | 3): Change => ({
        ...c, term: years, risks: [...c.risks, `You commit to ${term(years)}: Microsoft limits what you can return or exchange`], loses: [...c.loses, `the freedom to stop or resize for ${term(years)}`],
    });
    for (const { years, monthly, resources } of offers) {
        const now = (address: string) => estimate.resources.get(address)!, kept = (address: string) => now(address).monthly - (resources.get(address) ?? now(address).monthly);
        const same = [...resources.keys()].map(address => reserve({ address, sets: [], halved: 0, what: [`The same size, reserved for ${term(years)}`], last: 0, saving: kept(address), byUse: false, risks: [], loses: [] }, years)).sort((a, b) => b.saving - a.saving);
        added.push(setupOf(`reserved${years}`, monthly, same, estimate, plan.budget));
        if (!saves) { continue; }
        // The search starts with everything reserved, so a change counts for what it saves on top of that.
        const choices = await Promise.all(plan.choices.map(list => Promise.all(list.map(async (c): Promise<Change> => {
            const more = (await saves(changedCost(c, now(c.address))))[years === 1 ? 0 : 1];
            return { ...c, saving: c.saving + more - kept(c.address), term: more > 0 ? years : undefined };
        }))));
        const { chosen } = best(monthly, choices.map(list => list.filter(c => c.saving > 0.005)), plan.budget), sized = changesOf(chosen);
        // Without a change, or when nothing it picked can be reserved, it is a setup that is there already.
        if (!sized.length || plan.setups.some(s => Math.abs(s.after - chosen.cost) < 0.005)) { continue; }
        const changes = sized.map(c => { const whole = { ...c, saving: c.saving + kept(c.address) }; return c.term ? reserve({ ...whole, what: [...c.what, `Reserved for ${term(years)}`] }, years) : whole; });
        added.push(setupOf(`both${years}`, chosen.cost, [...changes, ...same.filter(s => !changes.some(c => c.address === s.address))].sort((a, b) => b.saving - a.saving), estimate, plan.budget));
    }
    return { ...plan, setups: [...plan.setups, ...added].sort((a, b) => b.after - a.after) };
}

export async function fit(project: Project, estimate: Estimate, wish: Budget, snapshotFile: string, usage: Usage = {}, defaultRegion = ''): Promise<Plan> {
    const book = new PriceBook({ snapshotFile, live: false, currency: estimate.currency });
    const budget = wish.currency === estimate.currency ? wish.amount
        : Math.round(wish.amount * await book.rate() / await new PriceBook({ snapshotFile, live: false, currency: wish.currency }).rate());
    const home = homeRegion(defaultRegion), all = new Map(project.resources.map(r => [r.address, r]));
    let approximate = false;

    const choices: Change[][] = [];
    for (const r of project.resources) {
        const now = estimate.resources.get(r.address);
        if (now?.status !== 'priced' || !now.monthly || wish.keep.includes(r.address)) { continue; }
        const found = options(r, all, wish.up);
        const offline = found.length ? await price(r, all, book, usage, home) : undefined;
        if (offline?.status !== 'priced' || !offline.monthly) { continue; }
        // Of all options that lose the same, only the cheapest matters.
        const cheapest = new Map<string, Change>();
        for (const o of found) {
            const cost = await price(resized(r, o), all, book, usage, home);
            // The built-in list gives the ratio; the price of today gives the amount.
            const saving = now.monthly * (1 - cost.monthly / offline.monthly), key = `${loss(o)}|${o.halved}|${o.risks.length}`;
            if (!/^(priced|usage|free)$/.test(cost.status) || saving < 0.005 || saving <= (cheapest.get(key)?.saving ?? 0) + 0.005) { continue; }
            cheapest.set(key, { ...o, address: r.address, saving, byUse: cost.status === 'usage', cost });
        }
        if (cheapest.size) { choices.push([...cheapest.values()]); }
        if (cheapest.size && !book.bundled(regionOf(r, r.instances[0].attrs, all) ?? home)) { approximate = true; }
    }
    const setup = (id: Setup['id'], from: Best): Setup => setupOf(id, from.cost, changesOf(from), estimate, budget);
    const { sizes, cuts, ...found } = best(estimate.monthly, choices, budget), chosen = setup('budget', found.chosen);
    const setups = [setup('now', { cost: estimate.monthly }), chosen, setup('same', sizes[0]), setup('sizes', cheapestOf(sizes)), setup('cheapest', cheapestOf(cuts))]
        // Two setups with the same price are the same choice; the first name fits best.
        .filter((s, i, every) => every.findIndex(x => Math.abs(x.after - s.after) < 0.005) === i).sort((a, b) => b.after - a.after);
    return { ...chosen, budget, before: estimate.monthly, asOf: book.date, approximate, setups, choices };
}
