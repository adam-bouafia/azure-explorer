/** Writes a plan as Terraform or Bicep: every resource that costs money, with the attributes that decide the price. */
import { Lazy } from '../hcl';
import { Attrs, Project, known, list } from '../terraform';
import { money } from '../render';
import { bicep } from './arm';
import { Estimate, term } from './estimate';
import { Change, Plan, apply } from './budget';

export interface CodeLine { text: string; kind: 'new' | 'note' | '' }

/** Only these are written. Everything else in a resource could hold a password. */
const PRICED = new Set(`sku sku_name sku_tier tier family edition size vm_size node_vm_size vcores capacity cpu memory instances node_count min_count max_count
    auto_scaling_enabled enable_auto_scaling worker_count zone_balancing_enabled zone_redundant min_replicas max_replicas min_capacity max_capacity replica_count read_replica_count
    replicas_per_master replicas_per_primary partition_count shard_count scale_units throughput max_throughput service_level requested_service_objective_name
    max_size_gb size_gb size_in_tb storage_mb storage_size_in_gb disk_size_gb os_disk_size_gb os_disk_type storage_account_type managed_disk_type disk_iops_read_write disk_mbps_read_write
    account_kind account_tier account_replication_type access_tier retention_in_days daily_quota_gb daily_data_cap_in_gb
    os_type license_type priority allocation_method outbound_type load_balancer_sku sku.name high_availability.mode`.split(/\s+/));
const BLOCKS = new Set(`sku template container os_disk storage default_node_pool high_availability network_profile autoscale_configuration autoscale_settings
    storage_os_disk storage_profile_os_disk`.split(/\s+/));

const isBlock = (v: any) => typeof v === 'object' && !Array.isArray(v) && !(v instanceof Lazy);
const written = (v: any): string => typeof v === 'string' ? JSON.stringify(v) : String(v);

/** The lines of one block, lined up the way `terraform fmt` does it. */
function body(before: Attrs, after: Attrs, changed: Set<string>, all: boolean, indent = '  ', path = ''): CodeLine[] {
    const attrs: { key: string; now: any; to: any }[] = [], blocks: CodeLine[] = [], gone: CodeLine[] = [];
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const at = path + key, now = known(before[key]), to = known(after[key]);
        if (changed.has(at) && to === undefined) { gone.push({ text: `${indent}# Take ${key} out`, kind: 'new' }); continue; }
        if (to === undefined || to === null) { continue; }
        const parts = list(to).filter(isBlock);
        if (parts.length) {
            if (!BLOCKS.has(key)) { continue; }
            parts.forEach((part, i) => {
                const inner = body(list(now)[i] ?? {}, part, changed, all, `${indent}  `, `${at}.`);
                if (inner.length) { blocks.push({ text: `${indent}${key} {`, kind: '' }, ...inner, { text: `${indent}}`, kind: '' }); }
            });
        } else if (typeof to !== 'object' && (changed.has(at) || all && (PRICED.has(key) || PRICED.has(at.split('.').slice(-2).join('.'))))) { attrs.push({ key, now, to }); }
    }
    const width = Math.max(0, ...attrs.map(a => a.key.length));
    const value = Math.max(0, ...attrs.filter(a => a.now !== a.to).map(a => written(a.to).length));
    return [...attrs.map(({ key, now, to }): CodeLine => {
        const text = `${indent}${key.padEnd(width)} = `;
        return now === to ? { text: text + written(to), kind: '' } : { text: `${text}${written(to).padEnd(value)} # was ${written(now)}`, kind: 'new' };
    }), ...gone, ...blocks];
}

export function suggestion(project: Project, estimate: Estimate, plan: Plan): CodeLine[] {
    if (project.language === 'arm') { return []; }
    const terraform = project.language === 'terraform', comment = terraform ? '#' : '//';
    return project.resources.flatMap((r): CodeLine[] => {
        const cost = estimate.resources.get(r.address);
        if (!cost || !/^(priced|usage|unpriced)$/.test(cost.status) || !r.instances.length) { return []; }
        const change: Change | undefined = plan.changes.find(c => c.address === r.address), sets = change?.sets ?? [], changed = new Set(sets.map(s => s.path));
        const write = (all: boolean) => r.instances.map(i => terraform ? body(i.attrs, apply(i.attrs, sets), changed, all) : bicep(r.type, i, sets, all));
        const copies = write(true), same = copies.every(c => JSON.stringify(c) === JSON.stringify(copies[0]));
        const amount = cost.status === 'usage' ? 'billed by use, not in the total' : cost.status === 'unpriced' ? 'no price found, not in the total'
            : change?.byUse ? `billed by use, was ${money(cost.monthly, estimate.currency)} per month`
            : `${money(cost.monthly - (change?.saving ?? 0), estimate.currency)} per month${change?.term ? `, reserved for ${term(change.term)}` : ''}${change ? `, was ${money(cost.monthly, estimate.currency)}` : ', stays the same'}`;
        const inner = same ? copies[0] : [...write(false)[0], { text: `  ${comment} The rest differs per copy and stays as it is`, kind: 'note' } as CodeLine];
        const { arm } = r.instances[0], head = terraform ? `resource "${r.type}" "${r.name}" {` : arm?.head ?? `resource ${r.name.split('::').pop()} '${r.type}' = {`;
        return [
            { text: `${comment} ${r.file}:${r.line}${r.instances.length > 1 ? `, ${r.instances.length} copies` : ''}, ${amount}`, kind: 'note' },
            ...(inner.length ? [{ text: head, kind: '' } as CodeLine, ...inner, { text: '}', kind: '' } as CodeLine] : [{ text: `${head}}`, kind: '' } as CodeLine]),
            { text: '', kind: '' },
        ];
    }).slice(0, -1);
}
