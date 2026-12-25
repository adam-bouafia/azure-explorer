/** Turns a project into a monthly estimate, line by line. */
import { Attrs, Project, Resource, regionOf } from '../terraform';
import { Billing, Context, Line, NotPriceable, billing } from './rules';
import { PriceBook, PriceBookOptions, PriceRow, PricesUnavailable } from './priceBook';

const HOURS = 730;
const FALLBACK_REGION = 'eastus';

export type Status = 'priced' | 'usage' | 'free' | 'included' | 'unpriced';
interface CostLine {
    label: string;
    quantity: number;
    /** What one unit costs in `unit`, in the estimate's currency. */
    unitPrice: number;
    unit: string;
    monthly: number;
    /** Name to set in cost.usage; the line counts only when it is set. */
    usage?: string;
    meter: string;
}
export interface ResourceCost {
    address: string;
    status: Status;
    monthly: number;
    count: number;
    region: string;
    lines: CostLine[];
    notes: string[];
    /** Why it is free, included or not priced. */
    reason?: string;
}
export interface Estimate {
    currency: string;
    /** Date of the oldest price used. */
    asOf: string;
    source: 'live' | 'bundled';
    monthly: number;
    resources: Map<string, ResourceCost>;
    /** Set when live prices were wanted but could not be fetched. */
    warning?: string;
}
/** Monthly quantities by resource address or type: { "azurerm_storage_account": { "storage_gb": 500 } } */
export type Usage = Record<string, Record<string, number>>;

/** `defaultRegion` is for code that leaves the region to the deployment, as most Bicep files do. */
export async function estimate(project: Project, prices: PriceBookOptions, usage: Usage = {}, defaultRegion = ''): Promise<Estimate> {
    const home = defaultRegion.toLowerCase().replace(/[^a-z0-9]/g, '') || FALLBACK_REGION;
    try { return await run(project, new PriceBook(prices), usage, home); }
    catch (e) {
        if (!(e instanceof PricesUnavailable)) { throw e; }
        const offline = await run(project, new PriceBook({ ...prices, live: false }), usage, home);
        offline.warning = `Live prices could not be fetched (${e.message}). These are the prices of ${offline.asOf} that ship with the extension.`;
        return offline;
    }
}

async function run(project: Project, book: PriceBook, usage: Usage, home: string): Promise<Estimate> {
    const all = new Map(project.resources.map(r => [r.address, r]));
    const [rate, ...costs] = await Promise.all([book.rate(), ...project.resources.map(r => price(r, all, book, usage, home))]);
    for (const c of costs) {
        c.monthly *= rate;
        c.lines.forEach(l => { l.monthly *= rate; l.unitPrice *= rate; });
    }
    book.save();
    return {
        currency: book.currency, asOf: book.asOf || new Date().toISOString().slice(0, 10), source: book.live ? 'live' : 'bundled',
        monthly: costs.reduce((sum, c) => sum + c.monthly, 0), resources: new Map(costs.map(c => [c.address, c])),
    };
}

async function price(r: Resource, all: Map<string, Resource>, book: PriceBook, usage: Usage, home: string): Promise<ResourceCost> {
    const out: ResourceCost = { address: r.address, status: 'free', monthly: 0, count: r.instances.length, region: '', lines: [], notes: [] };
    const notes = new Set<string>();
    if (r.countUnknown) { notes.add('How many of these there are is not known yet: priced as one'); }
    const set = { ...usage[r.type], ...usage[r.address] };
    const merged = new Map<string, CostLine>();
    const statuses = new Set<Status>();
    for (const { attrs, notes: read } of r.instances) {
        read?.forEach(n => notes.add(n));
        const one = await instance(r, attrs, all, book, set, notes, home);
        statuses.add(one.status);
        out.reason ??= one.reason;
        out.region ||= one.region;
        for (const l of one.lines) {
            const key = `${l.label}|${l.unitPrice}`;
            const same = merged.get(key);
            if (same) { same.quantity += l.quantity; same.monthly += l.monthly; } else { merged.set(key, l); }
        }
    }
    out.lines = [...merged.values()];
    out.monthly = out.lines.reduce((sum, l) => sum + l.monthly, 0);
    out.status = (['unpriced', 'priced', 'usage', 'included'] as Status[]).find(s => statuses.has(s)) ?? 'free';
    if (!r.instances.length) { out.reason = 'count is 0: not created'; }
    out.notes = [...notes];
    return out;
}

async function instance(r: Resource, attrs: Attrs, all: Map<string, Resource>, book: PriceBook, usage: Record<string, number>, notes: Set<string>, home: string): Promise<Omit<ResourceCost, 'address' | 'monthly' | 'count' | 'notes'>> {
    const c = new Context(r, attrs, all);
    const found = regionOf(r, attrs, all);
    let region = found ?? home;
    let bill: Billing;
    try { bill = billing(c); }
    catch (e) {
        if (e instanceof NotPriceable) { return { status: 'unpriced', reason: e.message, lines: [], region }; }
        throw e;
    }
    if ('free' in bill) { return { status: 'free', reason: bill.free, lines: [], region }; }
    if ('included' in bill) { return { status: 'included', reason: bill.included, lines: [], region }; }
    if ('usage' in bill) { return { status: 'usage', reason: bill.usage, lines: [], region }; }

    if (!found) { notes.add(`The code does not say the region: priced as ${home}. Change that under Prices`); }
    if (!book.live && !book.bundled(region)) { notes.add(`The offline price list has no ${region}: priced as East US`); region = FALLBACK_REGION; }
    c.notes.forEach(n => notes.add(n));

    const lines: CostLine[] = [];
    const missing: string[] = [];
    const queue = [...bill.lines];
    for (const line of queue) {
        const rows = await match(line, region, book);
        if (!rows.length) {
            if (line.or) { queue.push(line.or); } else { missing.push(line.label); }
            continue;
        }
        const quantity = line.usage ? usage[line.usage] ?? 0 : line.qty;
        const paid = rows.find(x => x.price > 0) ?? rows[0];
        lines.push({
            label: line.label, quantity, unitPrice: paid.price, unit: paid.unit, meter: `${paid.product}, ${paid.meter}`, usage: line.usage,
            monthly: charge(rows, quantity, !line.usage),
        });
    }
    if (missing.length) { return { status: 'unpriced', reason: `Azure lists no price in ${region} for: ${missing.join('; ')}`, lines, region }; }
    return { status: lines.every(l => l.usage && !l.quantity) ? 'usage' : 'priced', lines, region };
}

const plain = (s: string): string => s.toLowerCase().replace(/\s+/g, '');

/** The price rows of one meter, one row per volume tier, cheapest volume first. */
async function match(line: Line, region: string, book: PriceBook): Promise<PriceRow[]> {
    const one = (v: string | string[] | undefined) => v === undefined ? undefined : new Set([v].flat().map(plain));
    const skus = one(line.sku);
    const meters = one(line.meter);
    const places = line.region !== undefined ? [line.region] : [region, 'Global'];
    for (const place of places) {
        const rows = (await book.rows({ service: line.service, region: place, product: line.product, armSku: line.armSku })).filter(r =>
            (!skus || skus.has(plain(r.sku))) && (!meters || meters.has(plain(r.meter))) && !/ - Free$/.test(r.meter) && (!line.where || line.where(r)));
        if (rows.length) {
            // Some meters are listed per hour and per month: take the hourly one.
            const first = rows.find(r => /hour/i.test(r.unit)) ?? rows[0];
            const tiers = new Map(rows.filter(r => r.product === first.product && r.sku === first.sku && r.meter === first.meter && r.unit === first.unit).map(r => [r.from, r]));
            return [...tiers.values()].sort((a, b) => a.from - b.from);
        }
    }
    return [];
}

/** How often a meter is charged in a month for something that is always on. */
function perMonth(unit: string): number {
    return /second/i.test(unit) ? HOURS * 3600 : /hour/i.test(unit) ? HOURS : /day/i.test(unit) ? HOURS / 24 : 1;
}

/** "10K" -> 10000: how many things one priced unit holds. */
function unitSize(unit: string): number {
    const [, n, scale] = /^(\d+)\s?(K|M)?\b/.exec(unit) ?? [undefined, '1', undefined];
    return Number(n) * (scale === 'K' ? 1e3 : scale === 'M' ? 1e6 : 1);
}

export function monthlyUnits(unit: string, quantity: number, running: boolean): number {
    return quantity / unitSize(unit) * (running ? perMonth(unit) : 1);
}

const PER: Record<string, string> = { hour: ` × ${HOURS} hours`, day: ` × ${Math.round(HOURS / 24 * 10) / 10} days`, second: ` × ${(HOURS * 3600).toLocaleString('en')} seconds` };

/** The sum behind a line in words, e.g. "3 × $0.23 per hour × 730 hours". */
export function formula(line: CostLine, currency: string): string {
    const price = new Intl.NumberFormat('en', { style: 'currency', currency, maximumSignificantDigits: 4 }).format(line.unitPrice);
    const [, , rest] = /^(\d+)\s?(?:[KM]\b)?(.*)$/.exec(line.unit) ?? [undefined, '', line.unit];
    const size = unitSize(line.unit);
    const words = (rest ?? '').split('/').map(w => w.trim()).filter(Boolean).map(w => /^(GB|GiB|TB|TiB|MB|DTU|vCore)/.test(w) ? w : w.toLowerCase());
    if (size > 1) { words[0] = `${size.toLocaleString('en')}${words[0] ? ' ' + words[0] : ''}`; }
    const time = line.usage ? undefined : Object.keys(PER).find(t => new RegExp(t, 'i').test(line.unit));
    const expected = monthlyUnits(line.unit, line.quantity, !line.usage) * line.unitPrice;
    const tiers = Math.abs(expected - line.monthly) > 0.01 + expected * 0.01 ? ', with volume tiers' : '';
    return `${line.quantity.toLocaleString('en')} × ${price}${words.map(w => ` per ${w}`).join('')}${time ? PER[time] : ''}${tiers}`;
}

/**
 * Volume tiers: each part of the quantity is charged at the rate of the tier it falls in.
 * For something that is always on the tiers count how many there are, not how many hours they ran.
 */
function charge(tiers: PriceRow[], quantity: number, running: boolean): number {
    const units = quantity / unitSize(tiers[0].unit);
    const once = tiers.reduce((sum, t, i) => sum + Math.max(0, Math.min(units, tiers[i + 1]?.from ?? Infinity) - t.from) * t.price, 0);
    return once * (running ? perMonth(tiers[0].unit) : 1);
}
