/**
 * How each Azure resource is billed: which price meters, and how many of each.
 * A rule never guesses a tier. What it assumes it writes down as a note; what it cannot know it refuses.
 */
import { Unknown } from '../hcl';
import { Attrs, Resource, known, list } from '../terraform';
import type { PriceRow } from './priceBook';

export interface Line {
    label: string;
    service: string;
    product?: string;
    armSku?: string;
    sku?: string | string[];
    meter?: string | string[];
    where?: (r: PriceRow) => boolean;
    /** Overrides the region of the resource, for meters that are sold worldwide. */
    region?: string;
    qty: number;
    /** Set for what depends on use: the name to fill in under azureExplorer.cost.usage. */
    usage?: string;
    /** Tried when no meter matches this line. */
    or?: Line;
}
export type Billing = { lines: Line[] } | { free: string } | { included: string } | { usage: string };

export class NotPriceable extends Error {}

/** A value that nobody has filled in yet must not turn into a default. */
function certain(v: any, name: string): any {
    if (v instanceof Unknown) { throw new NotPriceable(`${name} is ${v.source}, which has no value yet`); }
    return v;
}

export class Context {
    readonly notes = new Set<string>();
    constructor(readonly resource: Resource, readonly attrs: Attrs, readonly all: Map<string, Resource>) {}

    /** Bicep and ARM do not use Terraform's names, so there the words are written out. */
    private named(path: string): string { return /\.tf$/.test(this.resource.file) ? path : path.replace(/[._]/g, ' '); }
    raw(path: string): any { return path.split('.').reduce((v, k) => list(v)[0]?.[k], this.attrs as any); }

    private value(path: string, fallback: any): any {
        const v = certain(this.raw(path), this.named(path));
        if (v === undefined || v === null || v === '') {
            if (fallback === undefined) { throw new NotPriceable(`${this.named(path)} is not set`); }
            return fallback;
        }
        return v;
    }
    str(path: string, fallback?: string): string { return String(this.value(path, fallback)); }
    num(path: string, fallback?: number): number {
        const n = Number(this.value(path, fallback));
        if (!Number.isFinite(n)) { throw new NotPriceable(`${this.named(path)} is not a number`); }
        return n;
    }
    flag(path: string, fallback = false): boolean { return String(this.value(path, fallback)) === 'true'; }
    note(text: string): void { this.notes.add(text); }

    /** The resource this one points at, by type. */
    target(type: RegExp, from = this.resource): Resource | undefined {
        return from.refs.map(r => this.all.get(r.to)).find(r => r && type.test(r.type));
    }
    /** How many instances of the matching types point at this resource. */
    children(type: RegExp): number {
        let n = 0;
        for (const r of this.all.values()) { if (type.test(r.type) && r.refs.some(x => x.to === this.resource.address)) { n += r.instances.length; } }
        return n;
    }
}

type Rule = (c: Context) => Billing;
const GB = (n: number) => `${n.toLocaleString('en-US')} GB`;
const times = (n: number, what: string) => n === 1 ? what : `${n} × ${what}`;

// ---------- Compute ----------

function vm(size: string, qty: number, windows: boolean, spot = false, label = 'Virtual machine'): Line {
    return {
        label: `${label}: ${times(qty, size.replace(/^Standard_/i, ''))}${windows ? ', Windows licence included' : ''}${spot ? ', Spot' : ''}`,
        service: 'Virtual Machines', armSku: size, qty,
        where: r => /Windows$/.test(r.product) === windows && /Spot$/.test(r.sku) === spot
            && !/Low Priority$/.test(r.sku) && !/cloud ?services|promo|dedicated host/i.test(r.product) && !/expired/i.test(r.meter),
    };
}

const DISK_SIZES: [gb: number, tier: number][] = [[4, 1], [8, 2], [16, 3], [32, 4], [64, 6], [128, 10], [256, 15], [512, 20], [1024, 30], [2048, 40], [4096, 50], [8192, 60], [16384, 70], [32767, 80]];

function disk(type: string, gb: number, qty: number, label: string, iops = 0, mbps = 0): Line[] {
    const [, kind, copies] = /^(Premium|StandardSSD|Standard|PremiumV2|UltraSSD)_(LRS|ZRS)$/i.exec(type) ?? [];
    const family = kind?.toLowerCase();
    if (!family) { throw new NotPriceable(`Unknown disk type ${type}`); }
    if (family === 'premiumv2' || family === 'ultrassd') {
        const v2 = family === 'premiumv2';
        const base = { service: 'Storage', product: v2 ? 'Azure Premium SSD v2' : 'Ultra Disks', sku: v2 ? 'Premium LRS' : 'Ultra LRS' };
        const meter = v2 ? 'Premium LRS Provisioned ' : 'Ultra LRS Provisioned ';
        return [
            { ...base, label: `${label}: ${GB(gb)} ${v2 ? 'Premium SSD v2' : 'Ultra Disk'}`, meter: meter + 'Capacity', qty: gb * qty },
            { ...base, label: `${label}: IOPS`, meter: meter + 'IOPS', qty: (iops || (v2 ? 3000 : 500)) * qty },
            { ...base, label: `${label}: throughput`, meter: meter + 'Throughput (MBps)', qty: (mbps || (v2 ? 125 : 8)) * qty },
        ];
    }
    const [letter, product] = family === 'premium' ? ['P', 'Premium SSD Managed Disks'] : family === 'standardssd' ? ['E', 'Standard SSD Managed Disks'] : ['S', 'Standard HDD Managed Disks'];
    const fits = DISK_SIZES.find(([size, tier]) => gb <= size && (letter !== 'S' || tier >= 4));
    if (!fits) { throw new NotPriceable(`No ${type} disk holds ${gb} GB`); }
    const sku = `${letter}${fits[1]} ${copies.toUpperCase()}`;
    return [{ label: `${label}: ${times(qty, `${letter}${fits[1]} (${GB(fits[0])}) ${product.replace(' Managed Disks', '')}`)}`, service: 'Storage', product, sku, meter: `${sku} Disk`, qty }];
}

function machine(c: Context, size: string, qty: number, windows: boolean): Billing {
    const spot = c.str('priority', 'Regular') === 'Spot';
    const byol = /^Windows_/.test(c.str('license_type', 'None'));
    if (spot) { c.note('Spot price of today; it moves, and Azure can evict the machine'); }
    if (/redhat|rhel|suse/i.test(String(known(c.raw('source_image_reference.publisher')) ?? ''))) { c.note('The Linux subscription of this image is billed on top'); }
    const lines = [vm(size, qty, windows && !byol, spot)];
    if (c.raw('os_disk.diff_disk_settings')) { c.note('Ephemeral OS disk: no disk cost'); }
    else {
        const gb = c.num('os_disk.disk_size_gb', windows ? 127 : 30);
        if (!known(c.raw('os_disk.disk_size_gb'))) { c.note(`OS disk size not set: counted as ${gb} GB, the usual ${windows ? 'Windows' : 'Linux'} image size`); }
        lines.push(...disk(c.str('os_disk.storage_account_type'), gb, qty, 'OS disk'));
    }
    for (const d of list(c.attrs.data_disk)) {
        const type = certain(d.storage_account_type, 'data_disk storage_account_type'), gb = certain(d.disk_size_gb, 'data_disk disk_size_gb');
        if (!type || !gb) { c.note('A data disk without a type or size is counted as Standard_LRS, 32 GB'); }
        lines.push(...disk(String(type ?? 'Standard_LRS'), Number(gb ?? 32), qty, 'Data disk'));
    }
    return { lines };
}

function legacyVm(c: Context): Billing {
    const windows = !!c.raw('os_profile_windows_config') || /windows/i.test(JSON.stringify(c.raw('storage_image_reference') ?? ''));
    const lines = [vm(c.str('vm_size'), 1, windows && !/^Windows_/.test(c.str('license_type', 'None')))];
    lines.push(...disk(c.str('storage_os_disk.managed_disk_type', 'Standard_LRS'), c.num('storage_os_disk.disk_size_gb', windows ? 127 : 30), 1, 'OS disk'));
    return { lines };
}

function nodePool(c: Context, at: string): Line[] {
    const get = (k: string) => at ? `${at}.${k}` : k;
    const size = c.str(get('vm_size'), '') || c.str(get('node_vm_size'), 'Standard_D2s_v3');
    const scales = c.flag(get('auto_scaling_enabled')) || c.flag(get('enable_auto_scaling'));
    const min = c.num(get('min_count'), 1);
    const nodes = c.num(get('node_count'), min);
    if (scales) { c.note(`Autoscaling from ${min} to ${c.num(get('max_count'), min)} nodes: priced at ${nodes}`); }
    if (nodes === 0) { c.note('This pool starts with no nodes'); return []; }
    const windows = c.str(get('os_type'), 'Linux') === 'Windows';
    const lines = [vm(size, nodes, windows, c.str(get('priority'), 'Regular') === 'Spot', `Nodes (${c.str(get('name'), 'pool')})`)];
    if (c.str(get('os_disk_type'), 'Managed') !== 'Ephemeral') {
        const cpus = Number(/_[A-Z]+(\d+)/i.exec(size)?.[1] ?? 2);
        const gb = c.num(get('os_disk_size_gb'), 0) || (cpus < 8 ? 128 : cpus < 16 ? 256 : cpus < 64 ? 512 : 1024);
        const premium = /^Standard_[A-Z]+\d+(-\d+)?[a-z]*s/i.test(size) || /_DS|_GS/i.test(size);
        lines.push(...disk(premium ? 'Premium_LRS' : 'StandardSSD_LRS', gb, nodes, 'Node OS disk'));
    }
    return lines;
}

function aks(c: Context): Billing {
    const tier = c.str('sku_tier', 'Free');
    const lines: Line[] = [];
    const plane = { label: `Control plane, ${tier} tier`, service: 'Azure Kubernetes Service', product: 'Azure Kubernetes Service', sku: 'Standard', qty: 1 };
    if (/^(Standard|Paid)$/.test(tier)) { lines.push({ ...plane, meter: 'Standard Uptime SLA' }); }
    if (tier === 'Premium') { lines.push({ ...plane, meter: 'Standard Long Term Support' }); }
    lines.push(...nodePool(c, 'default_node_pool'));
    if (c.str('network_profile.outbound_type', 'loadBalancer') === 'loadBalancer' && c.str('network_profile.load_balancer_sku', 'standard').toLowerCase() === 'standard') {
        lines.push(loadBalancerRules(1, 'Load balancer that AKS creates'), publicIp(1, 'Outbound public IP that AKS creates'));
    }
    return { lines };
}

function containerGroup(c: Context): Billing {
    let cpu = 0;
    let memory = 0;
    for (const x of list(c.attrs.container)) { cpu += Number(known(x.cpu) ?? NaN); memory += Number(known(x.memory) ?? NaN); }
    if (!(cpu > 0) || !(memory > 0)) { throw new NotPriceable('cpu or memory of a container has no value yet'); }
    c.note('Counted as running all month');
    const base = { service: 'Container Instances', product: 'Container Instances', sku: 'Standard' };
    const lines: Line[] = [
        { ...base, label: `${cpu} vCPU`, meter: 'Standard vCPU Duration', qty: cpu },
        { ...base, label: `${memory} GB memory`, meter: 'Standard Memory Duration', qty: memory },
    ];
    if (c.str('os_type', 'Linux') === 'Windows') { lines.push({ ...base, label: 'Windows licence', meter: 'Standard Windows Software Duration', qty: cpu }); }
    return { lines };
}

function containerApp(c: Context): Billing {
    const base = { service: 'Azure Container Apps', product: 'Azure Container Apps', sku: 'Standard' };
    const lines: Line[] = [
        { ...base, label: 'Busy vCPU seconds', meter: 'Standard vCPU Active Usage', qty: 0, usage: 'vcpu_seconds' },
        { ...base, label: 'Busy GiB seconds', meter: 'Standard Memory Active Usage', qty: 0, usage: 'gib_seconds' },
    ];
    const replicas = c.num('template.min_replicas', 0);
    if (replicas > 0) {
        let cpu = 0;
        let memory = 0;
        for (const x of list(c.raw('template.container'))) {
            if (!x.cpu || !x.memory) { c.note('A container without a size is counted as 0.25 vCPU, 0.5 GiB'); }
            cpu += Number(certain(x.cpu, 'container cpu') ?? 0.25);
            memory += parseFloat(String(certain(x.memory, 'container memory') ?? '0.5Gi'));
        }
        c.note('Replicas that are always on are counted at the idle rate; the monthly free grant is not subtracted');
        lines.unshift(
            { ...base, label: `${times(replicas, 'replica')} idle, ${cpu} vCPU`, meter: 'Standard vCPU Idle Usage', qty: cpu * replicas },
            { ...base, label: `${times(replicas, 'replica')} idle, ${memory} GiB`, meter: 'Standard Memory Idle Usage', qty: memory * replicas });
    }
    return { lines };
}

function containerAppEnvironment(c: Context): Billing {
    const base = { service: 'Azure Container Apps', product: 'Azure Container Apps', sku: 'Dedicated' };
    const lines: Line[] = [];
    for (const p of list(c.attrs.workload_profile)) {
        const m = /^(D|E)(\d+)$/.exec(String(known(p.workload_profile_type) ?? ''));
        const nodes = Number(known(p.minimum_count) ?? 0);
        if (!m) { continue; }
        if (!lines.length) { lines.push({ ...base, label: 'Dedicated plan management', meter: 'Dedicated Plan Management', qty: 1 }); }
        if (!nodes) { continue; }
        const cpu = Number(m[2]);
        lines.push(
            { ...base, label: `${times(nodes, m[0])} vCPU`, meter: 'Dedicated vCPU Usage', qty: cpu * nodes },
            { ...base, label: `${times(nodes, m[0])} memory`, meter: 'Dedicated Memory Usage', qty: cpu * (m[1] === 'E' ? 8 : 4) * nodes });
    }
    return lines.length ? { lines } : { free: 'You pay for the container apps in it' };
}

// ---------- App Service ----------

function appServicePlan(c: Context): Billing {
    const old = c.resource.type === 'azurerm_app_service_plan';
    const sku = (old ? c.str('sku.size') : c.str('sku_name')).replace(/\s+/g, '');
    const linux = old ? /linux/i.test(c.str('kind', 'Windows')) || c.flag('reserved') : c.str('os_type') === 'Linux';
    const workers = old ? c.num('sku.capacity', 1) : c.num('worker_count', 1);
    if (/^(Y1|FC1)$/i.test(sku)) { return { included: 'Consumption plan: the function apps in it pay per execution' }; }
    if (/^F1$/i.test(sku)) { return { free: 'Free tier' }; }
    const elastic = /^EP([123])$/i.exec(sku);
    if (elastic) {
        const [cpu, memory] = [[1, 3.5], [2, 7], [4, 14]][Number(elastic[1]) - 1];
        const base = { service: 'Functions', product: 'Premium Functions', sku: 'Premium' };
        c.note('Extra elastic instances under load come on top');
        return { lines: [
            { ...base, label: `${times(workers, sku)}: ${cpu * workers} vCPU`, meter: 'Premium vCPU Duration', qty: cpu * workers },
            { ...base, label: `${times(workers, sku)}: ${memory * workers} GiB memory`, meter: 'Premium Memory Duration', qty: memory * workers },
        ] };
    }
    const shared = /^(D1|SHARED)$/i.test(sku);
    const version = /v([234])$/i.exec(sku)?.[1];
    const family = shared ? 'Shared' : /^B/i.test(sku) ? 'Basic' : /^S/i.test(sku) ? 'Standard' : /^P/i.test(sku) ? 'Premium' : /^I/i.test(sku) ? 'Isolated' : '';
    if (!family) { throw new NotPriceable(`No price rule for plan size ${sku}`); }
    if (/^P[123]$/i.test(sku) && linux) { throw new NotPriceable(`${sku} (Premium v1) is not sold for Linux; did you mean ${sku}v3?`); }
    return { lines: [{
        label: `${times(workers, sku)}, ${linux ? 'Linux' : 'Windows'}`, service: 'Azure App Service',
        product: `Azure App Service ${family}${version ? ` v${version}` : ''} Plan${linux ? ' - Linux' : ''}`, sku: shared ? 'Shared' : sku, qty: workers,
    }] };
}

function webApp(c: Context): Billing {
    if (/function/.test(c.resource.type)) {
        const plan = c.target(/service_plan$/);
        const sku = String(known(plan?.instances[0]?.attrs.sku_name) ?? '');
        const flex = /flex/.test(c.resource.type) || sku === 'FC1';
        if (flex || sku === 'Y1') {
            const base = flex ? { service: 'Functions', product: 'Flex Consumption', sku: 'On Demand' } : { service: 'Functions', product: 'Functions', sku: 'Standard' };
            const m = flex ? 'On Demand' : 'Standard';
            return { lines: [
                { ...base, label: 'Execution time (GB-seconds)', meter: `${m} Execution Time`, qty: 0, usage: 'gb_seconds' },
                { ...base, label: 'Executions', meter: `${m} Total Executions`, qty: 0, usage: 'executions' },
            ] };
        }
    }
    return { included: 'Paid through its App Service plan' };
}

// ---------- Network ----------

const publicIp = (qty: number, label = 'Static IPv4 address', tier = 'Standard', method = 'Static'): Line =>
    ({ label, service: 'Virtual Network', product: 'IP Addresses', sku: tier, meter: `${tier} IPv4 ${method} Public IP`, qty });

const loadBalancerRules = (rules: number, label = `Rules: ${rules}, the first 5 included`, tier = 'Standard'): Line =>
    ({ label, service: 'Load Balancer', region: 'Global', product: 'Load Balancer', sku: tier, meter: `${tier} Included LB Rules and Outbound Rules`, qty: rules ? 1 : 0 });

function loadBalancer(c: Context): Billing {
    const sku = c.str('sku', 'Standard');
    if (sku === 'Basic') { return { free: 'Basic load balancer (retired by Azure in September 2025)' }; }
    const data = { service: 'Load Balancer', region: 'Global', product: 'Load Balancer', label: 'Data processed (GB)', qty: 0, usage: 'data_gb' };
    if (sku === 'Gateway') {
        return { lines: [{ label: 'Gateway load balancer', service: 'Load Balancer', region: 'Global', product: 'Load Balancer', sku: 'Gateway', meter: 'Gateway', qty: 1 }, { ...data, sku: 'Gateway', meter: 'Gateway Data Processed' }] };
    }
    const tier = c.str('sku_tier', 'Regional') === 'Global' ? 'Global' : 'Standard';
    const rules = c.children(/^azurerm_lb_(rule|outbound_rule)$/);
    if (!rules) { c.note('No load balancing or outbound rules found, and Azure charges nothing until there is one'); }
    const lines = [loadBalancerRules(rules, undefined, tier)];
    if (rules > 5) { lines.push({ label: `${rules - 5} more rules`, service: 'Load Balancer', region: 'Global', product: 'Load Balancer', sku: tier, meter: `${tier} Overage LB Rules and Outbound Rules`, qty: rules - 5 }); }
    lines.push({ ...data, sku: tier, meter: `${tier} Data Processed` });
    return { lines };
}

function appGateway(c: Context): Billing {
    const name = c.str('sku.name');
    const auto = c.raw('autoscale_configuration');
    const instances = auto ? c.num('autoscale_configuration.min_capacity') : c.num('sku.capacity', 1);
    const v1 = /^(Standard|WAF)_(Small|Medium|Large)$/i.exec(name);
    if (v1) {
        return { lines: [{ label: times(instances, name), service: 'Application Gateway', product: `${/waf/i.test(v1[1]) ? 'WAF' : 'Basic'} Application Gateway`, sku: v1[2], meter: `${v1[2]} Gateway`, qty: instances }] };
    }
    const [product, sku] = /^Basic$/i.test(name) ? ['Application Gateway Basic v2', 'Basic'] : /^WAF_v2$/i.test(name) ? ['Application Gateway WAF v2', 'Standard'] : ['Application Gateway Standard v2', 'Standard'];
    c.note(auto ? `Autoscaling: priced at the minimum of ${instances} instances` : 'Each instance reserves 10 capacity units');
    return { lines: [
        { label: `${name} gateway`, service: 'Application Gateway', product, sku, meter: `${sku} Fixed Cost`, qty: 1 },
        { label: `${instances * 10} capacity units`, service: 'Application Gateway', product, sku, meter: `${sku} Capacity Units`, qty: instances * 10 },
    ] };
}

function vnetGateway(c: Context): Billing {
    const sku = c.str('sku');
    if (c.str('type', 'Vpn') === 'ExpressRoute') {
        const names: Record<string, [string, string]> = { Standard: ['Standard', 'Standard'], HighPerformance: ['High Performance', 'High Performance'], UltraPerformance: ['Ultra High Performance', 'Ultra High Performance'] };
        const [product, s] = names[sku] ? [`ExpressRoute ${names[sku][0]} Gateway`, names[sku][1]] : ['ExpressRoute Gateway', sku];
        return { lines: [{ label: `${sku} ExpressRoute gateway`, service: 'ExpressRoute', product, sku: s, meter: [`${s} Gateway`, `${s} Unit`], qty: 1 }] };
    }
    return { lines: [{ label: `${sku} VPN gateway`, service: 'VPN Gateway', product: 'VPN Gateway', sku, meter: sku === 'Basic' ? 'Basic Gateway' : sku, qty: 1 }] };
}

function firewall(c: Context): Billing {
    const tier = c.str('sku_tier', 'Standard');
    const hub = c.str('sku_name', 'AZFW_VNet') === 'AZFW_Hub';
    const sku = hub ? `${tier} ${tier === 'Standard' ? 'Secure' : 'Secured'} Virtual Hub` : tier;
    const base = { service: 'Azure Firewall', product: 'Azure Firewall', sku };
    return { lines: [
        { ...base, label: `${tier} firewall`, meter: `${sku} Deployment`, qty: 1 },
        { ...base, label: 'Data processed (GB)', meter: `${sku} Data Processed`, qty: 0, usage: 'data_gb' },
    ] };
}

function bastion(c: Context): Billing {
    const sku = c.str('sku', 'Basic');
    if (sku === 'Developer') { return { free: 'Developer tier' }; }
    const units = c.num('scale_units', 2);
    const base = { service: 'Azure Bastion', product: 'Azure Bastion', sku };
    const lines: Line[] = [{ ...base, label: `${sku} bastion`, meter: `${sku} Gateway`, qty: 1 }];
    if (units > 2) { lines.push({ ...base, label: `${units - 2} extra scale units`, meter: `${sku} Additional Gateway`, qty: units - 2 }); }
    return { lines };
}

// ---------- Databases ----------

const CORES = ['1 vCore', 'vCore'];
const byol = (c: Context, path = 'license_type') => c.str(path, 'LicenseIncluded') === 'BasePrice';

function sqlCompute(model: string, cores: number, family: string, copies: number, zone: boolean, licence: boolean): Line[] {
    const hyper = model === 'HS';
    const name = model === 'BC' ? 'Business Critical' : 'General Purpose';
    const series = /^Gen5$/i.test(family) ? 'Compute Gen5' : /^Fsv2$/i.test(family) ? 'Compute FSv2 Series' : /^PRMS$/i.test(family) && hyper ? 'Premium Series Compute' : undefined;
    if (!series) { throw new NotPriceable(`No price rule for ${family} hardware`); }
    const product = hyper ? `SQL Database ${series === 'Compute Gen5' ? 'SingleDB' : 'Single'}/Elastic Pool Hyperscale - ${series}` : `SQL Database Single/Elastic Pool ${name} - ${series}`;
    const lines: Line[] = [{ label: `${times(copies, `${cores} vCores`)}, ${hyper ? 'Hyperscale' : name}`, service: 'SQL Database', product, sku: CORES, meter: 'vCore', qty: cores * copies }];
    if (zone && model === 'GP') { lines.push({ label: 'Zone redundancy', service: 'SQL Database', product, sku: ['1 vCore Zone Redundancy', 'vCore ZR Zone Redundancy'], qty: cores }); }
    if (licence && !hyper) { lines.push({ label: 'SQL Server licence', service: 'SQL Database', region: 'Global', product: `SQL Database Single/Elastic Pool ${name} - SQL License`, sku: 'vCore', qty: cores }); }
    return lines;
}

function sqlStorage(model: string, gb: number, zone: boolean): Line {
    const name = model === 'BC' ? 'Business Critical' : 'General Purpose';
    const sku = zone && model === 'GP' ? `${name} Zone Redundancy` : name;
    return { label: `${GB(gb)} storage`, service: 'SQL Database', product: `SQL Database Single/Elastic Pool ${name} - Storage`, sku, meter: `${sku} Data Stored`, qty: gb };
}

function sqlDatabase(c: Context): Billing {
    const sku = c.resource.type === 'azurerm_sql_database' ? c.str('requested_service_objective_name', '') || c.str('edition', 'GP_S_Gen5_2') : c.str('sku_name', c.raw('elastic_pool_id') ? 'ElasticPool' : 'GP_S_Gen5_2');
    if (/^ElasticPool$/i.test(sku)) { return { included: 'Paid through its elastic pool' }; }
    if (!known(c.raw('sku_name')) && c.resource.type !== 'azurerm_sql_database') { c.note('sku_name not set: Azure creates a serverless GP_S_Gen5_2 database'); }
    if (/^Free$/i.test(sku)) { return { free: 'Free tier' }; }
    const dtu = /^(Basic|S\d+|P\d+)$/i.exec(sku)?.[1];
    if (dtu) {
        const s = /^basic$/i.test(dtu) ? 'B' : dtu.toUpperCase();
        const tier = s === 'B' ? 'Basic' : s[0] === 'S' ? 'Standard' : 'Premium';
        const included = tier === 'Standard' ? 250 : /^P1[15]$/.test(s) ? 4096 : 500;
        return { lines: [{ label: `${tier}${s === 'B' ? '' : ` ${s}`} (DTU)`, service: 'SQL Database', product: `SQL Database Single ${tier}`, sku: s, qty: 1 }, ...extraSpace(c, tier, included)] };
    }
    const v = /^(GP|BC|HS)_(S_)?([A-Za-z0-9]+)_(\d+)$/.exec(sku);
    if (!v) { throw new NotPriceable(`No price rule for database size ${sku}`); }
    const [, model, serverless, family, cores] = v;
    const zone = c.flag('zone_redundant');
    if (serverless) {
        c.note('Serverless: billed per vCore second while the database is awake');
        const lines: Line[] = [{
            label: 'vCore hours', service: 'SQL Database', product: model === 'HS' ? 'SQL Database SingleDB Hyperscale - Serverless - Compute Gen5' : 'SQL Database General Purpose - Serverless - Compute Gen5',
            sku: '1 vCore', meter: 'vCore', qty: 0, usage: 'vcore_hours',
        }];
        if (model === 'GP') { lines.push(sqlStorage('GP', storageGb(c), zone)); }
        return { lines };
    }
    const copies = model === 'HS' ? 1 + c.num('read_replica_count', 0) : 1;
    const lines = sqlCompute(model, Number(cores), family, copies, zone, !byol(c));
    lines.push(model === 'HS'
        ? { label: 'Storage (GB)', service: 'SQL Database', product: 'SQL Database Hyperscale - Storage', sku: 'Hyperscale', meter: 'Hyperscale Data Stored', qty: 0, usage: 'storage_gb' }
        : sqlStorage(model, storageGb(c), zone));
    return { lines };
}

function storageGb(c: Context, path = 'max_size_gb'): number {
    if (!known(c.raw(path))) { c.note(`${path} not set: counted as 32 GB, the Azure default`); }
    return c.num(path, 32);
}

/** Space above what a DTU size includes. Basic has a fixed size. */
function extraSpace(c: Context, tier: string, included: number): Line[] {
    const extra = tier === 'Basic' ? 0 : c.num('max_size_gb', included) - included;
    return extra > 0 ? [{ label: `${GB(extra)} storage above the included ${GB(included)}`, service: 'SQL Database', product: `SQL Database ${tier} - Storage`, sku: tier, meter: 'Data Stored', qty: extra }] : [];
}
/** Included GB of a Premium pool by eDTU; a Standard pool includes 1 GB per eDTU. */
const PREMIUM_POOL: Record<number, number> = { 125: 250, 250: 500, 500: 750, 1000: 1024, 1500: 1536, 2000: 2048, 2500: 2560, 3000: 3072, 3500: 3548, 4000: 4096 };

function elasticPool(c: Context): Billing {
    const tier = c.str('sku.tier');
    const size = c.num('sku.capacity');
    if (/^(Basic|Standard|Premium)$/.test(tier)) {
        return { lines: [{ label: `${tier} pool, ${size} eDTU`, service: 'SQL Database', product: `SQL Database Elastic Pool - ${tier}`, sku: '1 DTU', meter: 'eDTUs', qty: size }, ...extraSpace(c, tier, tier === 'Premium' ? PREMIUM_POOL[size] ?? size : size)] };
    }
    const model = tier === 'BusinessCritical' ? 'BC' : tier === 'Hyperscale' ? 'HS' : 'GP';
    const lines = sqlCompute(model, size, c.str('sku.family', 'Gen5'), 1, c.flag('zone_redundant'), !byol(c));
    if (model !== 'HS') { lines.push(sqlStorage(model, storageGb(c), c.flag('zone_redundant'))); }
    return { lines };
}

function managedInstance(c: Context): Billing {
    const [model, family] = c.str('sku_name').split('_');
    if (family !== 'Gen5') { throw new NotPriceable(`No price rule for ${c.str('sku_name')}`); }
    const name = model === 'BC' ? 'Business Critical' : 'General Purpose';
    const cores = c.num('vcores');
    const paid = Math.max(0, c.num('storage_size_in_gb') - 32);
    const lines: Line[] = [{ label: `${cores} vCores, ${name}`, service: 'SQL Managed Instance', product: `SQL Managed Instance ${name} - Compute Gen5`, sku: CORES, meter: 'vCore', qty: cores }];
    const zone = c.flag('zone_redundant_enabled') ? ' Zone Redundancy' : '';
    if (zone) { lines.push({ label: 'Zone redundancy', service: 'SQL Managed Instance', product: `SQL Managed Instance ${name} - Compute Gen5`, sku: 'vCore ZR Zone Redundancy', meter: 'Zone Redundancy vCore', qty: cores }); }
    if (!byol(c)) { lines.push({ label: 'SQL Server licence', service: 'SQL Managed Instance', region: 'Global', product: `SQL Managed Instance ${name} - SQL License`, sku: 'vCore', qty: cores }); }
    if (paid) { lines.push({ label: `${GB(paid)} storage above the free 32 GB`, service: 'SQL Managed Instance', product: `SQL Managed Instance ${name} - Storage`, sku: name + zone, meter: `${name}${zone} Data Stored`, qty: paid }); }
    return { lines };
}

function flexibleServer(c: Context): Billing {
    const mysql = /mysql/.test(c.resource.type);
    const service = `Azure Database for ${mysql ? 'MySQL' : 'PostgreSQL'}`;
    const sku = c.str('sku_name');
    const m = /^(B|GP|MO)_(Standard_([A-Z]+)(\d+)([a-z]*)(?:_(v\d+))?)$/i.exec(sku);
    if (!m) { throw new NotPriceable(`No price rule for server size ${sku}`); }
    const [, tier, size, letter, count, extra, version = ''] = m;
    const copies = c.raw('high_availability') ? 2 : 1;
    if (copies === 2) { c.note('High availability runs a second server with its own storage'); }
    const cores = Number(count);
    const label = times(copies, size.replace('Standard_', ''));
    let compute: Line;
    if (tier.toUpperCase() === 'B' && !version) {
        const name = `B${count}${extra}`;
        compute = { label, service, where: r => /Flexible Server Burstable BS/.test(r.product), meter: [name, `${name} vCore`], qty: copies };
    } else {
        const series = `${letter}${extra}${version}`;
        const like = new RegExp(`Flex.*\\b${series}\\b`, 'i');
        // MySQL sells its v4 machines under a product name without the series in it.
        const plain = mysql && /^[DE]dsv4$/i.test(series) ? `${letter.toUpperCase() === 'D' ? 'General Purpose' : 'Memory Optimized'} Series Compute` : undefined;
        const fits = (r: PriceRow) => plain ? r.product.endsWith(`Flexible Server ${plain}`) : like.test(r.product);
        compute = { label: `${label} (${cores * copies} vCores)`, service, where: fits, sku: CORES, qty: cores * copies, or: { label, service, where: fits, meter: `${cores} vCore`, qty: copies } };
    }
    const gb = mysql ? c.num('storage.size_gb', 20) : c.num('storage_mb', 32768) / 1024;
    if (!known(c.raw(mysql ? 'storage.size_gb' : 'storage_mb'))) { c.note(`Storage not set: counted as ${gb} GB, the smallest size`); }
    return { lines: [compute, {
        label: `${GB(gb)} storage${copies === 2 ? ' × 2' : ''}`, service, product: `${service} ${mysql ? 'Flexible' : 'Flex'} Server Storage`, sku: 'Storage', meter: 'Storage Data Stored', qty: gb * copies,
    }] };
}

function cosmosThroughput(c: Context): Billing {
    let account = c.target(/^azurerm_cosmosdb_account$/);
    for (let at = c.target(/^azurerm_cosmosdb_/), i = 0; !account && at && i < 3; i++) { account = c.target(/^azurerm_cosmosdb_account$/, at); at = c.target(/^azurerm_cosmosdb_/, at); }
    const a = account?.instances[0]?.attrs ?? {};
    const regions = Math.max(1, list(a.geo_location).length);
    const base = { service: 'Azure Cosmos DB', product: 'Azure Cosmos DB' };
    const storage: Line = { ...base, label: 'Data stored (GB)', sku: 'RUs', meter: 'Data Stored', qty: 0, usage: 'storage_gb' };
    if (list(a.capabilities).some(x => known(x.name) === 'EnableServerless')) {
        return { lines: [{ label: 'Request units (millions)', service: 'Azure Cosmos DB', product: 'Azure Cosmos DB serverless', sku: 'RUs', meter: '1M RUs', qty: 0, usage: 'million_requests' }, storage] };
    }
    if (known(a.free_tier_enabled ?? a.enable_free_tier) === true) { c.note('The free tier (first 1,000 RU/s of the account) is not subtracted'); }
    if (regions > 1) { c.note(`Throughput is paid in each of the ${regions} regions of the account`); }
    const max = c.num('autoscale_settings.max_throughput', 0);
    if (max) {
        c.note(`Autoscale: priced at its floor of ${max / 10} RU/s; at full load it costs ten times as much`);
        return { lines: [{ label: `${max / 10} RU/s autoscale${regions > 1 ? ` × ${regions} regions` : ''}`, service: 'Azure Cosmos DB', product: 'Azure Cosmos DB autoscale', sku: 'AP1', meter: 'AP1 100 RUs', qty: max / 1000 * regions }, storage] };
    }
    const ru = c.num('throughput', 0);
    if (!ru) { return { included: 'Shares the throughput of its database' }; }
    const multi = known(a.multiple_write_locations_enabled ?? a.enable_multiple_write_locations) === true;
    // A region spread over zones counts for 1.25; Azure waives that for autoscale and for several write regions.
    const zoned = multi ? 0 : list(a.geo_location).filter(g => String(known(g.zone_redundant)) === 'true').length;
    if (zoned) { c.note('Zone redundancy adds a quarter to the throughput of a region'); }
    return { lines: [{ ...base, label: `${ru} RU/s${regions > 1 ? ` × ${regions} regions` : ''}`, sku: multi ? 'mRUs' : 'RUs', meter: multi ? '100 Multi-master RU/s' : '100 RU/s', qty: ru / 100 * (regions + zoned / 4) }, storage] };
}

function redis(c: Context): Billing {
    const tier = c.str('sku_name');
    const size = `${c.str('family')}${c.num('capacity')}`;
    const base = { service: 'Redis Cache', product: `Azure Redis Cache ${tier}`, sku: size };
    const shards = Math.max(1, c.num('shard_count', 1));
    const extra = c.num('replicas_per_master', c.num('replicas_per_primary', 1)) - 1;
    const lines: Line[] = [{ ...base, label: `${tier} ${size}${shards > 1 ? `, ${shards} shards` : ''}`, meter: `${size} Cache`, qty: shards }];
    if (tier === 'Premium' && extra > 0) { lines.push({ ...base, label: `${extra} extra replica${extra > 1 ? 's' : ''} per shard`, meter: `${size} Cache Instance`, qty: extra * shards }); }
    return { lines };
}

// ---------- Storage, messaging, the rest ----------

function storageAccount(c: Context): Billing {
    const copies = c.str('account_replication_type').replace(/^RA(GZ?RS)$/, 'RA-$1');
    const kind = c.str('account_kind', 'StorageV2');
    const premium = c.str('account_tier') === 'Premium';
    if (premium && kind !== 'BlockBlobStorage') { return { usage: 'Billed per GB; no price rule for premium files and page blobs yet' }; }
    const tier = premium ? 'Premium' : c.str('access_tier', 'Hot');
    const product = premium ? 'Premium Block Blob' : c.flag('is_hns_enabled') ? 'Azure Data Lake Storage Gen2 Hierarchical Namespace' : 'General Block Blob v2';
    c.note('Reads, writes and outgoing traffic come on top');
    return { lines: [{ label: `Data stored (GB), ${tier} ${copies}`, service: 'Storage', product, sku: `${tier} ${copies}`, meter: `${tier} ${copies} Data Stored`, qty: 0, usage: 'storage_gb' }] };
}

function registry(c: Context): Billing {
    const sku = c.str('sku');
    const base = { service: 'Container Registry', product: 'Container Registry', sku };
    const lines: Line[] = [{ ...base, label: `${sku} registry`, meter: `${sku} Registry Unit`, qty: 1 }];
    const copies = list(c.attrs.georeplications).length + c.children(/^azurerm_container_registry_replication$/);
    if (copies) { lines.push({ ...base, label: `${copies} geo-replica${copies > 1 ? 's' : ''}`, meter: `${sku} Registry Replication Unit`, qty: copies }); }
    return { lines };
}

function serviceBus(c: Context): Billing {
    const sku = c.str('sku');
    const base = { service: 'Service Bus', product: 'Service Bus', sku };
    if (sku === 'Premium') { const n = c.num('capacity', 1); return { lines: [{ ...base, label: `${times(n, 'messaging unit')}`, meter: 'Premium Messaging Unit', qty: n }] }; }
    const operations: Line = { ...base, label: 'Operations (millions)', meter: `${sku} Messaging Operations`, qty: 0, usage: 'million_operations' };
    return { lines: sku === 'Standard' ? [{ ...base, label: 'Standard namespace', meter: 'Standard Base Unit', qty: 1 }, operations] : [operations] };
}

function eventHubs(c: Context): Billing {
    if (c.resource.type === 'azurerm_eventhub_cluster') { return { lines: [{ label: 'Dedicated capacity unit', service: 'Event Hubs', product: 'Event Hubs', sku: 'Dedicated', meter: 'Dedicated Capacity Unit', qty: 1 }] }; }
    if (known(c.raw('dedicated_cluster_id')) || c.raw('dedicated_cluster_id') instanceof Unknown) { return { included: 'Paid through its dedicated cluster' }; }
    const sku = c.str('sku');
    const n = c.num('capacity', 1);
    const unit = sku === 'Premium' ? 'Processing Unit' : 'Throughput Unit';
    const base = { service: 'Event Hubs', product: 'Event Hubs', sku };
    const lines: Line[] = [{ ...base, label: `${times(n, `${sku} ${unit.toLowerCase()}`)}`, meter: `${sku} ${unit}`, qty: n }];
    if (sku !== 'Premium') { lines.push({ ...base, label: 'Events (millions)', meter: `${sku} Ingress Events`, qty: 0, usage: 'million_events' }); }
    return { lines };
}

function apiManagement(c: Context): Billing {
    const [name, units = '1'] = c.str('sku_name').split('_');
    const tier = name.replace(/V2$/i, ' v2');
    const n = Number(units);
    const base = { service: 'API Management', product: 'API Management', sku: tier };
    if (/^Consumption$/i.test(tier)) { return { lines: [{ ...base, label: 'Calls', meter: 'Consumption Calls', qty: 0, usage: 'calls' }] }; }
    // The v2 tiers sell every unit after the first at their own rate.
    const lines: Line[] = [{ ...base, label: `${tier} unit`, meter: `${tier} Unit`, qty: / v2$/.test(tier) ? 1 : n }];
    if (/ v2$/.test(tier) && n > 1) { lines.push({ ...base, label: `${n - 1} more unit${n > 2 ? 's' : ''}`, meter: `${tier} Secondary Unit`, qty: n - 1 }); }
    return { lines };
}

function search(c: Context): Billing {
    const names: Record<string, string> = { basic: 'Basic', standard: 'Standard S1', standard2: 'Standard S2', standard3: 'Standard S3', storage_optimized_l1: 'Storage Optimized L1', storage_optimized_l2: 'Storage Optimized L2' };
    const given = c.str('sku').toLowerCase();
    if (given === 'free') { return { free: 'Free tier' }; }
    const sku = names[given];
    if (!sku) { throw new NotPriceable(`No price rule for ${given}`); }
    const units = c.num('replica_count', 1) * c.num('partition_count', 1);
    return { lines: [{ label: `${times(units, `${sku} search unit`)}`, service: 'Azure Cognitive Search', product: 'Azure AI Search', sku, meter: `${sku} Unit`, qty: units }] };
}

const one = (line: Omit<Line, 'qty'>): Rule => () => ({ lines: [{ ...line, qty: 1 }] });

const RULES: Record<string, Rule> = {
    linux_virtual_machine: c => machine(c, c.str('size'), 1, false),
    windows_virtual_machine: c => machine(c, c.str('size'), 1, true),
    virtual_machine: legacyVm,
    linux_virtual_machine_scale_set: c => machine(c, c.str('sku'), c.num('instances', 1), false),
    windows_virtual_machine_scale_set: c => machine(c, c.str('sku'), c.num('instances', 1), true),
    orchestrated_virtual_machine_scale_set: c => machine(c, c.str('sku_name'), c.num('instances', 1), !!c.raw('os_profile.windows_configuration')),
    virtual_machine_scale_set: c => {
        const windows = !!c.raw('os_profile_windows_config');
        const n = c.num('sku.capacity');
        return { lines: [vm(c.str('sku.name'), n, windows && !/^Windows_/.test(c.str('license_type', 'None'))), ...disk(c.str('storage_profile_os_disk.managed_disk_type', 'Standard_LRS'), windows ? 127 : 30, n, 'OS disk')] };
    },
    managed_disk: c => ({ lines: disk(c.str('storage_account_type'), c.num('disk_size_gb'), 1, 'Disk', c.num('disk_iops_read_write', 0), c.num('disk_mbps_read_write', 0)) }),
    kubernetes_cluster: aks,
    kubernetes_cluster_node_pool: c => ({ lines: nodePool(c, '') }),
    container_group: containerGroup,
    container_app: containerApp,
    container_app_environment: containerAppEnvironment,
    container_registry: registry,
    service_plan: appServicePlan,
    app_service_plan: appServicePlan,
    static_web_app: c => c.str('sku_tier', 'Free') === 'Free' ? { free: 'Free tier' } : { lines: [{ label: 'Standard app', service: 'Azure App Service', product: 'Static Web Apps', sku: 'Standard', meter: 'Standard App', qty: 1 }] },
    public_ip: c => {
        const method = c.str('allocation_method', 'Static');
        // Only Basic addresses can be dynamic, and older provider versions made Basic the default.
        const sku = method === 'Dynamic' ? 'Basic' : c.str('sku', 'Standard');
        const global = c.str('sku_tier', 'Regional') === 'Global';
        return { lines: [publicIp(1, `${sku} IPv4 address`, global ? 'Global' : sku, method)] };
    },
    public_ip_prefix: c => { const n = 2 ** (32 - c.num('prefix_length', 28)); return { lines: [{ label: `${n} addresses`, service: 'Virtual Network', product: 'Public IP Prefix', sku: 'Standard', meter: 'Standard Static IP Addresses', qty: n }] }; },
    lb: loadBalancer,
    application_gateway: appGateway,
    virtual_network_gateway: vnetGateway,
    firewall, bastion_host: bastion,
    nat_gateway: () => ({ lines: [
        { label: 'NAT gateway', service: 'NAT Gateway', region: 'Global', product: 'NAT Gateway', sku: 'Standard', meter: 'Standard Gateway', qty: 1 },
        { label: 'Data processed (GB)', service: 'NAT Gateway', region: 'Global', product: 'NAT Gateway', sku: 'Standard', meter: 'Standard Data Processed', qty: 0, usage: 'data_gb' }] }),
    private_endpoint: one({ label: 'Private endpoint', service: 'Virtual Network', region: 'Global', where: r => /Private Link/.test(r.product), meter: 'Standard Private Endpoint' }),
    virtual_hub: one({ label: 'Virtual hub', service: 'Virtual WAN', product: 'Virtual WAN', sku: 'Standard Hub', meter: 'Standard Hub Unit' }),
    network_ddos_protection_plan: one({ label: 'DDoS network protection', service: 'Azure DDOS Protection', product: 'Azure DDOS Protection', meter: 'Network Protection Plan' }),
    dns_zone: () => ({ lines: [
        { label: 'DNS zone', service: 'Azure DNS', region: 'Zone 1', product: 'Azure DNS', sku: 'Public', meter: 'Public Zone', qty: 1 },
        { label: 'Queries (millions)', service: 'Azure DNS', region: 'Zone 1', product: 'Azure DNS', sku: 'Public', meter: 'Public Queries', qty: 0, usage: 'million_queries' }] }),
    private_dns_zone: () => ({ lines: [
        { label: 'Private DNS zone', service: 'Azure DNS', region: '', product: 'Azure DNS', sku: 'Private', meter: 'Private Zone', qty: 1 },
        { label: 'Queries (millions)', service: 'Azure DNS', region: 'Zone 1', product: 'Azure DNS', sku: 'Private', meter: 'Private Queries', qty: 0, usage: 'million_queries' }] }),
    cdn_frontdoor_profile: c => {
        const sku = c.str('sku_name').split('_')[0];
        c.note('Traffic and requests come on top');
        return { lines: [{ label: `Front Door ${sku}`, service: 'Azure Front Door Service', region: 'Zone 1', product: 'Azure Front Door', sku, meter: `${sku} Base Fees`, qty: 1 }] };
    },
    mssql_database: sqlDatabase,
    sql_database: sqlDatabase,
    mssql_elasticpool: elasticPool,
    mssql_managed_instance: managedInstance,
    postgresql_flexible_server: flexibleServer,
    mysql_flexible_server: flexibleServer,
    cosmosdb_account: () => ({ included: 'You pay for the throughput and storage of its databases' }),
    redis_cache: redis,
    storage_account: storageAccount,
    netapp_pool: c => {
        const level = c.str('service_level');
        const gib = c.num('size_in_tb') * 1024;
        return { lines: [{ label: `${GB(gib)} ${level} pool`, service: 'Azure NetApp Files', product: 'Azure NetApp Files', sku: level, meter: `${level} Capacity`, qty: gib }] };
    },
    iothub: c => {
        const sku = c.str('sku.name');
        const n = c.num('sku.capacity');
        return sku === 'F1' ? { free: 'Free tier' } : { lines: [{ label: times(n, `${sku} unit`), service: 'IoT Hub', product: 'IoT Hub', sku, meter: `${sku} Unit`, qty: n }] };
    },
    servicebus_namespace: serviceBus,
    eventhub_namespace: eventHubs,
    eventhub_cluster: eventHubs,
    api_management: apiManagement,
    search_service: search,
    signalr_service: c => {
        const [tier] = c.str('sku.name').split('_');
        const n = c.num('sku.capacity', 1);
        return tier === 'Free' ? { free: 'Free tier' } : { lines: [{ label: times(n, `${tier} unit`), service: 'SignalR', product: 'SignalR', sku: tier, meter: `${tier} Unit`, qty: n }] };
    },
    log_analytics_workspace: c => {
        const sku = c.str('sku', 'PerGB2018');
        if (sku === 'Free') { return { free: 'Free tier' }; }
        if (!/^pergb2018$/i.test(sku)) { throw new NotPriceable(`No price rule for ${sku}`); }
        return { lines: [{ label: 'Logs ingested (GB)', service: 'Log Analytics', product: 'Log Analytics', sku: 'Analytics Logs', meter: 'Analytics Logs Data Ingestion', qty: 0, usage: 'ingested_gb' }] };
    },
    key_vault: c => {
        const sku = /premium/i.test(c.str('sku_name')) ? 'Premium' : 'Standard';
        return { lines: [{ label: 'Operations', service: 'Key Vault', product: 'Key Vault', sku, meter: 'Operations', qty: 0, usage: 'operations' }] };
    },
    key_vault_managed_hardware_security_module: one({ label: 'Managed HSM pool', service: 'Key Vault', product: 'Key Vault HSM Pool', sku: 'Standard B1', meter: 'Standard B1 Instance' }),
    backup_protected_vm: c => { c.note('Up to 500 GB per machine; backup storage comes on top'); return { lines: [{ label: 'Protected machine', service: 'Backup', product: 'Backup', sku: 'Azure VM', meter: 'Azure VM Protected Instance', qty: 1 }] }; },
};

/** Groups of types that share one answer. The first match wins. */
const GROUPS: [RegExp, Rule][] = [
    [/^(redis_enterprise_cluster|vpn_gateway|vpn_server_configuration_gateway|point_to_site_vpn_gateway|private_dns_resolver_(in|out)bound_endpoint|private_dns_resolver_dns_forwarding_ruleset|notification_hub_namespace|spring_cloud_(service|app|gateway)|batch_pool|cosmosdb_(postgresql_cluster|cassandra_cluster|cassandra_datacenter|sql_dedicated_gateway)|mssql_job_agent|data_factory_integration_runtime_azure(_ssis)?|log_analytics_cluster|container_registry_agent_pool|application_insights_standard_web_test|storage_sync|site_recovery_replicated_vm|automation_runbook_hybrid)$/,
        () => { throw new NotPriceable('No price rule for this resource type yet'); }],
    [/^(linux|windows)_(web|function)_app(_slot)?$|^function_app|^app_service(_slot)?$|^logic_app_standard$/, webApp],
    [/^cosmosdb_(sql|mongo|gremlin)_(database|container|collection|graph)$|^cosmosdb_(table|cassandra_keyspace|cassandra_table)$/, cosmosThroughput],
    [/^arm_deployment_scripts$/, () => ({ usage: 'Billed for the minutes its container runs' })],
    [/^arm_(network_profiles|cdn_web_application_firewall_policies|connections|application_definitions)$/, () => ({ free: 'No charge of its own' })],
    [/^arm_part_/, () => ({ included: 'Part of the resource it belongs to' })],
    [/^application_insights$/, () => ({ included: 'Billed through its Log Analytics workspace' })],
    [/^(recovery_services_vault|data_protection_backup_vault)$/, () => ({ usage: 'Billed per protected instance and per GB of backups' })],
    [/^(cognitive_account|cognitive_deployment|ai_services|ai_foundry|openai_.*)$/, () => ({ usage: 'Billed per request or per token' })],
    [/^(logic_app_workflow|data_factory|eventgrid_(topic|system_topic|domain|namespace)|communication_service|automation_account|cdn_profile|cdn_endpoint|traffic_manager_profile)$/, () => ({ usage: 'Billed per run, message or GB' })],
    [/^(databricks_workspace|machine_learning_workspace|synapse_workspace|batch_account)$/, () => ({ usage: 'Billed for the compute that runs in it' })],
    [/^virtual_network_peering$/, () => ({ usage: 'Billed per GB that crosses the peering' })],
    [/^monitor_(metric_alert|scheduled_query_rules|activity_log_alert)/, () => ({ usage: 'Metric and log alerts cost a small amount per rule' })],
    [/^(resource_group|resource_provider|management_|subscription|policy_|role_|user_assigned_identity|federated_identity|virtual_network$|virtual_wan$|subnet|network_security|application_security_group|network_interface|route|nat_gateway_|lb_|private_dns_|private_link_service$|dns_|public_ip_|firewall_|web_application_firewall_policy$|ip_group|local_network_gateway$|virtual_network_|virtual_hub_|network_watcher|network_manager|availability_set$|proximity_placement_group$|virtual_machine_extension|virtual_machine_(run|data|automanage)|ssh_public_key|disk_|shared_image|image$|marketplace|maintenance_|mssql_|sql_|postgresql_flexible_server_|mysql_flexible_server_|cosmosdb_|storage_|servicebus_|eventhub|eventgrid_|api_management_|key_vault_|app_configuration_|container_registry_|container_app_|container_connected|kubernetes_cluster_(ext|flux|trusted)|kubernetes_flux|app_service_|static_site_|static_web_app_|cdn_frontdoor_|log_analytics_|monitor_|application_insights_|portal_|backup_policy_|backup_container|data_protection_backup_(policy|instance)|recovery_services_|data_factory_|logic_app_|automation_|signalr_|redis_|search_|express_route_circuit_|consumption_budget|cost_|security_center_contact|advanced_threat|resource_policy|template_|dev_test_global|orchestrated_|function_app_|spring_cloud_|batch_|notification_|bastion_|vpn_|traffic_manager_|netapp_|iothub_|site_recovery_|virtual_desktop_|point_to_site|cognitive_)/, () => ({ free: 'No charge of its own' })],
];

export function billing(c: Context): Billing {
    const type = c.resource.type.replace(/^azurerm_/, '').replace(/^static_site$/, 'static_web_app');
    const rule = Object.prototype.hasOwnProperty.call(RULES, type) ? RULES[type] : GROUPS.find(([re]) => re.test(type))?.[1];
    if (!rule) { throw new NotPriceable('No price rule for this resource type yet'); }
    return rule(c);
}
