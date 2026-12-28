/** Turns a Terraform project into what the map shows: boxes, things in them, and lines between them. */
import { Project, Resource, known, list } from './terraform';
import { Estimate, Status, term } from './pricing/estimate';
import { Change, capacity, resized } from './pricing/budget';
import { Finding, SEVERITIES, Severity } from './security';
import { iconName, typeLabel } from './icons';

export interface Node {
    id: string;
    /** The Azure name when the code states it, else the Terraform name. */
    name: string;
    typeLabel: string;
    icon: string;
    count: number;
    countUnknown: boolean;
    fact?: string;
    monthly: number;
    /** What it costs now, when the map shows a setup that changes it. */
    was?: number;
    /** Its size now, when that setup has another. */
    sizeWas?: string;
    status?: Status;
    severity?: Severity;
    findingCount: number;
    /** Addresses of small parts (rules, secrets, network cards) shown as part of this node. */
    parts: string[];
}
export interface Group { id: string; kind: 'resourceGroup' | 'network' | 'subnet'; title: string; detail?: string; groups: Group[]; nodes: Node[] }
export interface Edge { from: string; to: string; label: string }
export interface Graph { root: Group; edges: Edge[]; hidden: string[] }
interface GraphOptions { exclude: string[]; showSku: boolean; showAddresses: boolean; showLines: boolean; showCost: boolean; threshold: Severity | 'none'; changes?: Change[] }

const RG = 'azurerm_resource_group', VNET = 'azurerm_virtual_network', SUBNET = 'azurerm_subnet';
const GROUPS = new Set([RG, VNET, SUBNET]);
/** These only connect two other resources, so they become a line. */
const GLUE = /_association$|_attachment$|_role_assignment$|_assignment$|_peering$|_virtual_network_link$|_diagnostic_setting$|_virtual_network_swift_connection$|_autoscale_setting$/;
const ALWAYS_DRAWN = /^azurerm_(app_service|sql_database|mssql_database|mssql_managed_instance|managed_disk|kubernetes_cluster_node_pool|container_app)$/;
/** References that allow traffic from a subnet, or reach into one, do not place the resource in it. */
const NOT_INSIDE = /acl|rule|allow|virtual_network_subnet_id|depends_on/;

const text = (v: any) => typeof v === 'string' || typeof v === 'number' ? String(v) : undefined;
const firstWord = (type: string) => type.replace('azurerm_', '').split('_')[0];

/** One short fact worth reading on the map. Attributes are named one by one, so a secret can never get here. */
export function facts(r: Resource): [string, string][] {
    const a = r.instances[0]?.attrs ?? {};
    const out: [string, string][] = [];
    const add = (label: string, ...values: any[]) => {
        const parts = values.flatMap(v => list(known(v))).map(text).filter((v): v is string => !!v);
        if (parts.length) { out.push([label, parts.join(' ')]); }
    };
    const sku = list(known(a.sku))[0], pool = list(known(a.default_node_pool))[0], storage = list(known(a.storage_account_type));
    if (sku && typeof sku === 'object') { add('Size', known(sku.name) ?? known(sku.size), known(sku.capacity) > 1 ? `x ${sku.capacity}` : undefined); }
    else { add('Size', sku); }
    const redis = text(known(a.family)) && text(known(a.capacity));
    add('Size', a.vm_size ?? a.size ?? a.sku_name, redis ? `${a.family}${a.capacity}` : undefined);
    if (pool) { add('Nodes', known(pool.node_count) > 1 ? `${pool.node_count} x` : undefined, pool.vm_size); }
    const containers = list(known(list(known(a.template))[0]?.container ?? a.container)), cpu = text(known(containers[0]?.cpu)), memory = text(known(containers[0]?.memory));
    if (containers.length === 1 && cpu && memory) { add('Size', `${cpu} vCPU, ${/i$/.test(memory) ? memory.replace(/(\d)([A-Z])/, '$1 $2') : `${memory} GB`}`); }
    if (known(a.account_replication_type)) { add('Storage', a.account_tier, a.account_replication_type); }
    if (known(a.disk_size_gb)) { add('Disk', `${a.disk_size_gb} GB`, storage[0]); }
    add('Addresses', known(a.address_space) ?? known(a.address_prefixes) ?? known(a.address_prefix));
    add('Version', a.kubernetes_version ?? (typeof known(a.version) === 'object' ? undefined : a.version));
    add('Instances', a.instances ?? a.worker_count);
    add('Region', a.location);
    return out;
}

const sizeOf = (r: Resource) => facts(r).find(f => f[0] !== 'Region' && f[0] !== 'Addresses')?.[1];
/** The size after a change; when the size stays, what the change does in a few words. */
export function sizeWith(r: Resource, change?: Change): string | undefined {
    if (change?.term && !change.sets.length) { return `Reserved for ${term(change.term)}`; }
    const now = sizeOf(r), to = sizeOf(resized(r, change));
    return !change || to && to !== now ? to : !change.halved && change.risks[0]?.split(':')[0] || capacity(change);
}

export function buildGraph(project: Project, estimate: Estimate | undefined, findings: Finding[], options: GraphOptions): Graph {
    const all = new Map(project.resources.map(r => [r.address, r]));
    const excluded = new Set(options.exclude);
    const hidden: string[] = [];
    const visible = project.resources.filter(r => {
        const show = /^(azurerm|azapi|azuread|arm)_/.test(r.type) && !excluded.has(r.type) && (r.instances.length > 0 || r.countUnknown);
        if (!show) { hidden.push(r.address); }
        return show;
    });
    const shown = new Set(visible.map(r => r.address));
    const targets = (r: Resource) => r.refs.filter(ref => shown.has(ref.to) && ref.to !== r.address);
    const cost = (r: Resource) => estimate?.resources.get(r.address);

    // Small parts go into the thing they belong to.
    const partOf = new Map<string, string>();
    const interfaceUsers = new Map<string, string>();
    for (const r of visible) {
        for (const ref of targets(r)) {
            if (/virtual_machine/.test(r.type) && !GLUE.test(r.type) && all.get(ref.to)!.type === 'azurerm_network_interface') { interfaceUsers.set(ref.to, r.address); }
        }
    }
    for (const r of visible) {
        if (GROUPS.has(r.type) || GLUE.test(r.type) || ALWAYS_DRAWN.test(r.type)) { continue; }
        if (interfaceUsers.has(r.address)) { partOf.set(r.address, interfaceUsers.get(r.address)!); continue; }
        // Parts that only Azure's own languages name go into whatever they were written under.
        const above = r.type.startsWith('arm_part_') ? targets(r).find(ref => ref.via === 'parent' && !GROUPS.has(all.get(ref.to)!.type)) : undefined;
        if (above) { partOf.set(r.address, above.to); continue; }
        if ((cost(r)?.monthly ?? 0) > 0 || cost(r)?.status === 'usage') { continue; }
        const parent = targets(r).find(ref => {
            const type = all.get(ref.to)!.type;
            return !GROUPS.has(type) && ref.via !== 'depends_on' && (firstWord(type) === firstWord(r.type) || r.type === 'azurerm_federated_identity_credential' && type === 'azurerm_user_assigned_identity' || /extension$|run_command$/.test(r.type) && /virtual_machine/.test(type));
        });
        if (parent) { partOf.set(r.address, parent.to); }
    }
    const owner = (address: string): string => {
        const seen = new Set<string>();
        while (partOf.has(address) && !seen.has(address)) { seen.add(address); address = partOf.get(address)!; }
        return address;
    };

    // Boxes: resource group, network, subnet.
    const root: Group = { id: '', kind: 'resourceGroup', title: '', groups: [], nodes: [] };
    const boxes = new Map<string, Group>();
    const nameOf = (r: Resource) => {
        const name = r.instances.length === 1 ? text(known(r.instances[0].attrs.name)) : undefined;
        return name ?? r.name;
    };
    const literalGroups = new Map<string, string>();
    for (const r of visible) {
        const name = r.type === RG ? text(known(r.instances[0]?.attrs.name)) : undefined;
        if (name) { literalGroups.set(name.toLowerCase(), r.address); }
    }
    const direct = (r: Resource, type: string, skip?: RegExp) => targets(r).find(ref => all.get(ref.to)!.type === type && !(skip?.test(ref.via)))?.to;
    const resourceGroupOf = (r: Resource, seen = new Set<string>()): string | undefined => {
        if (seen.has(r.address)) { return undefined; }
        seen.add(r.address);
        const ref = targets(r).find(x => x.via === 'resource_group_name' && all.get(x.to)!.type === RG)?.to;
        if (ref) { return ref; }
        const literal = text(known(r.instances[0]?.attrs.resource_group_name));
        if (literal) { return literalGroups.get(literal.toLowerCase()) ?? `name:${literal}`; }
        for (const x of targets(r)) {
            const target = all.get(x.to)!;
            const found = target.type === RG ? target.address : resourceGroupOf(target, seen);
            if (found) { return found; }
        }
        return undefined;
    };
    const box = (id: string): Group => {
        const existing = boxes.get(id);
        if (existing) { return existing; }
        const r = all.get(id);
        const many = r && (r.instances.length > 1 || r.countUnknown) ? ` ×${r.countUnknown ? '?' : r.instances.length}` : '';
        const group: Group = {
            id, groups: [], nodes: [],
            kind: r?.type === VNET ? 'network' : r?.type === SUBNET ? 'subnet' : 'resourceGroup',
            title: r ? nameOf(r) + many : id.slice('name:'.length),
            detail: !r ? 'not in this code' : r.type === RG ? text(known(r.instances[0]?.attrs.location)) : options.showAddresses ? facts(r).find(f => f[0] === 'Addresses')?.[1] : undefined
        };
        boxes.set(id, group);
        const network = r?.type === SUBNET ? direct(r, VNET) : undefined;
        const parent = network ?? (r && r.type !== RG ? resourceGroupOf(r) : undefined);
        (parent ? box(parent) : root).groups.push(group);
        return group;
    };
    visible.filter(r => GROUPS.has(r.type)).forEach(r => box(r.address));

    // A security group, route table or NAT gateway used by one subnet stands in that subnet.
    const glue = visible.filter(r => GLUE.test(r.type));
    const subnetsOf = new Map<string, Set<string>>();
    for (const r of glue) {
        const ends = targets(r).map(x => x.to);
        const subnet = ends.find(e => all.get(e)!.type === SUBNET), other = ends.find(e => !GROUPS.has(all.get(e)!.type));
        if (subnet && other && /^azurerm_subnet_/.test(r.type)) { subnetsOf.set(other, (subnetsOf.get(other) ?? new Set()).add(subnet)); }
    }

    const nodes = new Map<string, Node>();
    const perAddress = new Map<string, Finding[]>();
    const limit = options.threshold === 'none' ? -1 : SEVERITIES.indexOf(options.threshold);
    for (const f of findings) {
        if (SEVERITIES.indexOf(f.severity) <= limit) { const at = owner(f.address); perAddress.set(at, [...perAddress.get(at) ?? [], f]); }
    }
    for (const r of visible) {
        if (GROUPS.has(r.type) || GLUE.test(r.type) || owner(r.address) !== r.address) { continue; }
        const own = perAddress.get(r.address) ?? [];
        const change = options.changes?.find(c => c.address === r.address);
        const node: Node = {
            id: r.address, name: nameOf(r), typeLabel: typeLabel(r.type), icon: iconName(r.type),
            count: r.instances.length, countUnknown: r.countUnknown,
            fact: change || options.showSku ? sizeWith(r, change) : undefined,
            monthly: (cost(r)?.monthly ?? 0) - (change?.saving ?? 0), was: change && cost(r)?.monthly, sizeWas: change && sizeOf(resized(r, change)) !== sizeOf(r) ? sizeOf(r) : undefined, status: !options.showCost ? undefined : change?.byUse ? 'usage' : cost(r)?.status,
            severity: SEVERITIES.find(s => own.some(f => f.severity === s)), findingCount: own.length, parts: []
        };
        nodes.set(r.address, node);
    }
    for (const r of visible) { const at = owner(r.address); if (at !== r.address) { nodes.get(at)?.parts.push(r.address); } }
    for (const node of nodes.values()) {
        const family = [node.id, ...node.parts].map(a => all.get(a)!);
        const linked = subnetsOf.get(node.id);
        const subnet = linked?.size === 1 ? [...linked][0] : family.map(r => direct(r, SUBNET, NOT_INSIDE)).find(Boolean);
        const group = subnet ?? resourceGroupOf(all.get(node.id)!);
        (group ? box(group) : root).nodes.push(node);
    }
    for (const call of project.modules.filter(m => !m.resolved)) {
        root.nodes.push({ id: call.name, name: call.name.replace(/^.*module\./, ''), typeLabel: 'Module, not read', icon: 'Module', count: 1, countUnknown: false, fact: call.source, monthly: 0, findingCount: 0, parts: [] });
    }

    // Lines.
    const edges = new Map<string, Edge>();
    const contains = (outer: string, inner: string): boolean => {
        const find = (g: Group): boolean => g.id === inner || g.nodes.some(n => n.id === inner) || g.groups.some(find);
        return boxes.has(outer) && find(boxes.get(outer)!);
    };
    const connect = (a: string, b: string, label: string) => {
        const from = owner(a), to = owner(b);
        const exists = (id: string) => nodes.has(id) || boxes.has(id);
        if (from === to || !exists(from) || !exists(to) || contains(from, to) || contains(to, from)) { return; }
        if (all.get(to)?.type === RG || all.get(from)?.type === RG) { return; }
        if (!edges.has(`${from} ${to}`) && !edges.has(`${to} ${from}`)) { edges.set(`${from} ${to}`, { from, to, label: label.replace(/_ids?$|_name$/, '').replace(/_/g, ' ') }); }
    };
    if (options.showLines) {
        for (const r of visible) {
            if (GLUE.test(r.type)) {
                const ends = targets(r).filter(x => x.via !== 'depends_on').sort((a, b) => +(b.via === 'principal_id') - +(a.via === 'principal_id')).map(x => x.to).filter(to => all.get(to)!.type !== RG);
                ends.slice(1).forEach(to => connect(ends[0], to, typeLabel(r.type)));
            } else if (!GROUPS.has(r.type)) {
                targets(r).filter(x => x.via !== 'depends_on' && !/^(location|resource_group_name|name|tags)$/.test(x.via)).forEach(x => connect(r.address, x.to, x.via));
            }
        }
    }
    return { root, edges: [...edges.values()], hidden };
}
