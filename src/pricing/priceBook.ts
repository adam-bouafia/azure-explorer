/**
 * Azure list prices from Microsoft's public Retail Prices API (no key, no sign-in).
 * Order: memory, disk cache, live API, and the snapshot that ships with the extension.
 *
 * Everything is read in US dollars and converted once at the end. The API can answer in euros itself, but it rounds
 * to four decimals, which turns small prices per second or per GB into zero. It uses one fixed rate for all its
 * prices, so the rate is read from its most expensive disk.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

interface PriceQuery { service: string; region: string; product?: string; armSku?: string; /** Reservations instead of pay-as-you-go. */ term?: boolean }
export interface PriceRow { product: string; sku: string; meter: string; unit: string; price: number; from: number; years?: number }

/** Thrown when live prices are needed and the API cannot be reached. */
export class PricesUnavailable extends Error {}

const API = 'https://prices.azure.com/api/retail/prices';
const FRESH_MS = 7 * 24 * 3600 * 1000;
const PARALLEL = 6;

type SnapshotRow = [service: string, region: string, product: string, sku: string, meter: string, armSku: string, unit: string, price: number, from: number];
interface Snapshot { date: string; regions: string[]; rates: Record<string, number>; rows: SnapshotRow[] }
type Cache = Record<string, { at: number; rows: PriceRow[] }>;
const RATE_METER: PriceQuery = { service: 'Storage', region: 'eastus', product: 'Premium SSD Managed Disks' };
type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export interface PriceBookOptions { snapshotFile: string; cacheDir?: string; live: boolean; currency: string; fetch?: Fetch; now?: () => number }

export class PriceBook {
    readonly currency: string;
    /** Date of the oldest price used, as YYYY-MM-DD. */
    asOf = '';
    private snapshot?: Snapshot;
    private index?: Map<string, SnapshotRow[]>;
    private cache: Cache = {};
    private dirty = false;
    private pending = new Map<string, Promise<PriceRow[]>>();
    private running = 0;
    private waiting: (() => void)[] = [];
    private readonly now: () => number;

    constructor(private readonly o: PriceBookOptions) {
        this.now = o.now ?? Date.now;
        this.currency = o.currency;
        const file = this.cacheFile();
        if (file && fs.existsSync(file)) {
            try { this.cache = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { this.cache = {}; }
        }
    }

    get live(): boolean { return this.o.live; }

    private cacheFile(): string | undefined {
        return this.o.live && this.o.cacheDir ? path.join(this.o.cacheDir, 'prices.json') : undefined;
    }

    save(): void {
        const file = this.cacheFile();
        if (!file || !this.dirty) { return; }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(this.cache));
        this.dirty = false;
    }

    /** What one US dollar is worth in the chosen currency, at Microsoft's own rate. */
    async rate(): Promise<number> {
        if (this.currency === 'USD') { return 1; }
        if (!this.o.live) {
            const rate = this.bundle().rates[this.currency];
            if (!rate) { throw new Error(`No exchange rate for ${this.currency}`); }
            return rate;
        }
        const p80 = async (currency?: string) => (await this.rows(RATE_METER, currency)).find(r => r.meter === 'P80 LRS Disk')?.price;
        const [usd, other] = await Promise.all([p80(), p80(this.currency)]);
        if (!usd || !other) { throw new PricesUnavailable(`no exchange rate for ${this.currency}`); }
        return other / usd;
    }

    rows(q: PriceQuery, currency = 'USD'): Promise<PriceRow[]> {
        const key = [q.service, q.region, q.product ?? '', q.armSku ?? '', currency, ...(q.term ? ['term'] : [])].join('|');
        let found = this.pending.get(key);
        if (!found) { this.pending.set(key, found = this.load(q, key, currency)); }
        return found;
    }

    private async load(q: PriceQuery, key: string, currency: string): Promise<PriceRow[]> {
        if (!this.o.live) { this.seen(this.bundle().date); return this.fromSnapshot(q); }
        const cached = this.cache[key];
        if (cached && this.now() - cached.at < FRESH_MS) { this.seen(day(cached.at)); return cached.rows; }
        try {
            const rows = await this.download(q, currency);
            this.cache[key] = { at: this.now(), rows };
            this.dirty = true;
            this.seen(day(this.now()));
            return rows;
        } catch (e: any) {
            if (cached) { this.seen(day(cached.at)); return cached.rows; }
            throw new PricesUnavailable(e?.message ?? String(e));
        }
    }

    private seen(date: string): void { if (!this.asOf || date < this.asOf) { this.asOf = date; } }

    private async download(q: PriceQuery, currency: string): Promise<PriceRow[]> {
        const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
        const filter = [
            `serviceName eq ${quote(q.service)}`, `armRegionName eq ${quote(q.region)}`, `priceType eq '${q.term ? 'Reservation' : 'Consumption'}'`,
            q.product && `productName eq ${quote(q.product)}`, q.armSku && `armSkuName eq ${quote(this.spelling(q.armSku))}`
        ].filter(Boolean).join(' and ');
        const rows: PriceRow[] = [];
        let url: string | undefined = `${API}?currencyCode=${quote(currency)}&$filter=${encodeURIComponent(filter)}`;
        while (url) {
            const page = await this.get(url);
            for (const r of page.Items ?? []) {
                rows.push({ product: r.productName, sku: r.skuName, meter: r.meterName, unit: r.unitOfMeasure, price: r.retailPrice, from: r.tierMinimumUnits, ...(r.reservationTerm ? { years: parseInt(r.reservationTerm) } : {}) });
            }
            url = typeof page.NextPageLink === 'string' && page.NextPageLink.startsWith('https://prices.azure.com') ? page.NextPageLink : undefined;
        }
        return rows;
    }

    private async get(url: string): Promise<any> {
        if (this.running >= PARALLEL) { await new Promise<void>(go => this.waiting.push(go)); }
        this.running++;
        try {
            const call: Fetch = this.o.fetch ?? (globalThis as any).fetch;
            for (let attempt = 0; ; attempt++) {
                const res = await call(url, { signal: AbortSignal.timeout(15000) });
                if (res.ok) { return await res.json(); }
                if (attempt === 2 || (res.status !== 429 && res.status < 500)) { throw new Error(`The price service answered ${res.status}`); }
                await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
            }
        } finally {
            this.running--;
            this.waiting.shift()?.();
        }
    }

    private bundle(): Snapshot {
        return this.snapshot ??= JSON.parse(zlib.gunzipSync(fs.readFileSync(this.o.snapshotFile)).toString('utf8'));
    }

    /** The day of the bundled prices. */
    get date(): string { return this.bundle().date; }

    /** True when the bundled prices know this region. */
    bundled(region: string): boolean { return this.bundle().regions.includes(region); }

    private fromSnapshot(q: PriceQuery): PriceRow[] {
        if (!this.index) {
            this.index = new Map();
            for (const r of this.bundle().rows) {
                const key = `${r[0]}|${r[1]}`;
                const at = this.index.get(key);
                if (at) { at.push(r); } else { this.index.set(key, [r]); }
            }
        }
        return (this.index.get(`${q.service}|${q.region}`) ?? [])
            .filter(r => (!q.product || r[2] === q.product) && (!q.armSku || r[5].toLowerCase() === q.armSku.toLowerCase()))
            .map(([, , product, sku, meter, , unit, price, from]) => ({ product, sku, meter, unit, price, from }));
    }

    /** The API compares SKU names case-sensitively, Terraform does not. */
    private spelling(armSku: string): string {
        const lower = armSku.toLowerCase();
        return this.bundle().rows.find(r => r[5].toLowerCase() === lower)?.[5] ?? armSku;
    }
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
