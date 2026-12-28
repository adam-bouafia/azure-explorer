/** Says a change of the budget plan in the names that Bicep uses. The rest of the plan speaks Terraform. */
import { describe } from '../armtypes';
import { Lazy, Unknown } from '../hcl';
import { Attrs, Instance, list } from '../terraform';
import { CodeLine } from './suggestion';
import { Set as Change, apply } from './budget';

type Leaf = [path: string, value: any];
const to = (path: string) => (value: any): Leaf[] => [[path, value]];
/** What else describes the size is optional and would contradict the new name. */
const sku = (...stale: string[]) => (value: any): Leaf[] => [['sku.name', value], ...stale.map((k): Leaf => [`sku.${k}`, undefined])];
const server = (value: string): Leaf[] => [['sku.name', value.replace(/^\w+?_/, '')], ...(/^B_/.test(value) ? [['sku.tier', 'Burstable'] as Leaf] : [])];

/** By azurerm type and attribute. */
const NAMES: Record<string, Record<string, (value: any) => Leaf[]>> = {
    linux_virtual_machine: { size: to('properties.hardwareProfile.vmSize'), 'os_disk.storage_account_type': to('properties.storageProfile.osDisk.managedDisk.storageAccountType') },
    linux_virtual_machine_scale_set: { sku: sku(), instances: to('sku.capacity'), 'os_disk.storage_account_type': to('properties.virtualMachineProfile.storageProfile.osDisk.managedDisk.storageAccountType') },
    kubernetes_cluster: { sku_tier: to('sku.tier'), 'default_node_pool.vm_size': to('properties.agentPoolProfiles.0.vmSize'), 'default_node_pool.node_count': to('properties.agentPoolProfiles.0.count') },
    kubernetes_cluster_node_pool: { vm_size: to('properties.vmSize'), node_count: to('properties.count') },
    service_plan: { sku_name: sku('tier', 'size', 'family'), worker_count: to('sku.capacity') },
    container_app: { 'template.container.cpu': to('properties.template.containers.0.resources.cpu'), 'template.container.memory': to('properties.template.containers.0.resources.memory'), 'template.min_replicas': to('properties.template.scale.minReplicas') },
    container_group: { 'container.cpu': to('properties.containers.0.properties.resources.requests.cpu'), 'container.memory': to('properties.containers.0.properties.resources.requests.memoryInGB') },
    container_registry: { sku: sku('tier') },
    postgresql_flexible_server: { sku_name: server, high_availability: () => [['properties.highAvailability.mode', 'Disabled']] },
    mssql_database: { sku_name: sku('tier', 'size', 'family', 'capacity'), max_size_gb: gb => [['properties.maxSizeBytes', gb * 2 ** 30]], license_type: to('properties.licenseType') },
    mssql_managed_instance: { vcores: to('properties.vCores') },
    redis_cache: { sku_name: to('properties.sku.name'), capacity: to('properties.sku.capacity') },
    servicebus_namespace: { sku: sku('tier'), capacity: to('sku.capacity') },
    eventhub_namespace: { capacity: to('sku.capacity') },
    application_gateway: { 'sku.capacity': to('properties.sku.capacity') },
    managed_disk: { storage_account_type: sku('tier') },
};
const COSMOS = { throughput: to('properties.options.throughput'), 'autoscale_settings.max_throughput': to('properties.options.autoscaleSettings.maxThroughput') };
const namesOf = (type: string) => /^cosmosdb_/.test(type) ? COSMOS : NAMES[type.replace(/^windows_/, 'linux_').replace(/^mysql_/, 'postgresql_')];

/** Only these are written. Everything else in a resource could hold a password. */
const PRICED = new RegExp(`^(${[
    '(properties\\.)?sku\\.(name|tier|family|capacity)', 'properties\\.hardwareProfile\\.vmSize', 'properties\\.(virtualMachineProfile\\.)?storageProfile\\.osDisk\\.(diskSizeGB|managedDisk\\.storageAccountType)',
    'properties\\.(agentPoolProfiles\\.\\d+\\.)?(vmSize|count|osDiskType|osDiskSizeGB)', 'properties\\.(vCores|storageSizeInGB|diskSizeGB|maxSizeBytes|zoneRedundant|retentionInDays|licenseType)',
    'properties\\.storage\\.storageSizeGB', 'properties\\.highAvailability\\.mode', 'properties\\.template\\.scale\\.(minReplicas|maxReplicas)', 'properties\\.template\\.containers\\.\\d+\\.resources\\.(cpu|memory)',
    'properties\\.containers\\.\\d+\\.properties\\.resources\\.requests\\.(cpu|memoryInGB)', 'properties\\.options\\.(throughput|autoscaleSettings\\.maxThroughput)',
].join('|')})$`);

const isObject = (v: any) => typeof v === 'object' && v !== null && !(v instanceof Lazy) && !(v instanceof Unknown);
export const read = (v: any, path: string): any => path.split('.').reduce((x, k) => isObject(x) ? x[k] : undefined, v);
function write(v: any, [key, ...rest]: string[], value: any): any {
    const copy = Array.isArray(v) ? [...v] : { ...v };
    copy[key] = rest.length ? write(copy[key], rest, value) : value;
    return copy;
}

/** The same resource after the change, in ARM's names. Undefined when there is no sure way to write it. */
export function changed(type: string, { arm, attrs }: Instance, sets: Change[]): { body: any; attrs: Attrs; paths: Set<string> } | undefined {
    if (!arm) { return undefined; }
    const paths = new Set<string>();
    let { body } = arm;
    for (const s of sets) {
        const leaves = namesOf(type)?.[s.path as keyof typeof COSMOS]?.(s.to);
        if (!leaves) { return undefined; }
        for (const [path, value] of leaves) {
            if (value === undefined && read(body, path) === undefined) { continue; }
            body = write(body, path.split('.'), value);
            paths.add(path);
        }
    }
    // Read back what was written: it has to mean what the plan was priced with.
    const got = describe(arm.type, body).attrs;
    return agrees(got, apply(attrs, sets), sets) ? { body, attrs: got, paths } : undefined;
}
const at = (attrs: Attrs, path: string) => path.split('.').reduce((v: any, k) => list(v)[0]?.[k], attrs);
/** Do both say the same about what a change sets? A number can be written as text. */
export const agrees = (a: Attrs, b: Attrs, sets: Change[]) => sets.every(s => String(at(a, s.path)) === String(at(b, s.path)));

/** What a change sets, in the names of the code: sku.name, hardwareProfile.vmSize. */
export function named(type: string, instance: Instance, sets: Change[]): { path: string; from: any; to: any }[] | undefined {
    const next = changed(type.replace(/^azurerm_/, ''), instance, sets);
    return next && [...next.paths].filter(path => read(next.body, path) !== undefined).map(path => {
        const size = (body: any) => { const v = read(body, path); return /Bytes$/.test(path) && typeof v === 'number' ? `${v / 2 ** 30} GB` : v; };
        return { path: path.split('.').filter(k => !/^(properties|\d+)$/.test(k)).slice(-2).join('.'), from: size(instance.arm!.body), to: size(next.body) };
    });
}

/** Bicep has no numbers with a decimal point. */
export const written = (v: any) => typeof v === 'string' ? `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\$\{/g, '\\${')}'` : typeof v === 'number' && !Number.isInteger(v) ? `json('${v}')` : String(v);

function lines(before: any, after: any, paths: Set<string>, all: boolean, indent: string, path = ''): CodeLine[] {
    return [...new Set([...Object.keys(before ?? {}), ...Object.keys(after)])].flatMap((key): CodeLine[] => {
        const at = path + key, now = before?.[key], next = after[key], name = Array.isArray(after) ? '' : `${key}: `;
        if (paths.has(at) && next === undefined) { return [{ text: `${indent}// Take ${key} out`, kind: 'new' }]; }
        if (isObject(next)) {
            const inner = lines(now, next, paths, all, `${indent}  `, `${at}.`), [open, close] = Array.isArray(next) ? '[]' : '{}';
            return inner.length ? [{ text: `${indent}${name}${open}`, kind: '' }, ...inner, { text: `${indent}${close}`, kind: '' }] : [];
        }
        if (!/^(string|number|boolean)$/.test(typeof next) || !(paths.has(at) || all && PRICED.test(at))) { return []; }
        const text = `${indent}${name}${written(next)}`;
        return [now === next ? { text, kind: '' } : { text: `${text} // was ${isObject(now) || now === undefined ? 'not set' : now instanceof Unknown ? 'not known' : written(now)}`, kind: 'new' }];
    });
}

export function bicep(type: string, instance: Instance, sets: Change[], all: boolean): CodeLine[] {
    const next = changed(type.replace(/^azurerm_/, ''), instance, sets);
    if (next) {
        // A node pool that is written inside its cluster has no "properties" around it.
        const { head, body } = instance.arm!, inside = head.startsWith('{');
        return inside ? lines(body.properties, next.body.properties, next.paths, all, '  ', 'properties.') : lines(body, next.body, next.paths, all, '  ');
    }
    return [{ text: `  // ${sets.length ? 'No code for this change: see the list below' : 'Written inside another resource'}`, kind: 'note' }];
}
