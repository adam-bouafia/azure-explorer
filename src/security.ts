/**
 * Security findings. A missing argument is judged by what the azurerm provider then does,
 * and a value that is not known yet is never reported.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Unknown } from './hcl';
import { Attrs, Project, Resource, known, list } from './terraform';

export type Severity = 'critical' | 'high' | 'medium' | 'low';
export const SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low'];
export interface Finding { address: string; id: string; severity: Severity; title: string; fix: string }

interface Look {
    r: Resource;
    a: Attrs;
    project: Project;
    /** Major version of the azurerm provider the project asks for, if it says so. */
    provider?: number;
    /** First argument of these that is set (arguments were renamed between provider versions). */
    get(...names: string[]): any;
    pointedAtBy(type: RegExp): boolean;
}
type Report = (id: string, severity: Severity, title: string, fix: string) => void;
type Check = (l: Look, report: Report) => void;

const isUnknown = (v: any): boolean => v instanceof Unknown;
const isTrue = (v: any): boolean => String(v) === 'true';
const isFalse = (v: any): boolean => String(v) === 'false';
/** Not switched on, and not merely unknown. */
const off = (v: any): boolean => !isUnknown(v) && !isTrue(v);
/** Not switched off, and not merely unknown. */
const on = (v: any): boolean => !isUnknown(v) && !isFalse(v);
const at = (v: any, key: string): any => list(v)[0]?.[key];

const oldTls: Check = ({ get }, report) => {
    const v = known(get('min_tls_version', 'minimum_tls_version', 'minimal_tls_version')) ?? known(at(get('site_config'), 'minimum_tls_version')) ?? known(at(get('site_config'), 'min_tls_version'));
    if (v !== undefined && /^(TLS|Tls)?(1[._]?[01]|Enforcement ?Disabled)$/i.test(String(v))) { report('old-tls', 'medium', `Accepts TLS ${String(v).replace(/^tls/i, '').replace('_', '.')}`, 'Set the minimum TLS version to 1.2'); }
};

const publicNetwork = (severity: Severity, restricted: (l: Look) => boolean = () => false): Check => (l, report) => {
    if (on(l.get('public_network_access_enabled')) && !restricted(l)) {
        report('public-network', severity, 'Reachable from the internet', l.pointedAtBy(/^azurerm_private_endpoint$/)
            ? 'It has a private endpoint, so set public_network_access_enabled = false' : 'Set public_network_access_enabled = false and add a private endpoint, or allow only your own networks');
    }
};
const denies = (acl: any): boolean => { const action = at(acl, 'default_action'); return isUnknown(action) || isUnknown(acl) || action === 'Deny'; };

const localAuth = (l: Look, report: Report) => {
    if (on(l.get('local_authentication_enabled', 'local_auth_enabled')) && !isTrue(l.get('local_authentication_disabled'))) {
        report('local-auth', 'low', 'Accepts keys next to Entra ID', 'Turn local authentication off and use managed identities');
    }
};

const webApp: Check = ({ get }, report) => {
    if (off(get('https_only'))) { report('http', 'high', 'Answers over plain HTTP', 'Set https_only = true'); }
    const site = get('site_config');
    if (known(at(site, 'ftps_state')) === 'AllAllowed') { report('ftp', 'medium', 'Allows unencrypted FTP', 'Set ftps_state = "Disabled" in site_config'); }
    if (isTrue(at(site, 'remote_debugging_enabled'))) { report('debugging', 'medium', 'Remote debugging is on', 'Set remote_debugging_enabled = false in site_config'); }
    if (!get('identity')) { report('identity', 'low', 'No managed identity', 'Add an identity block, so the app needs no stored credentials'); }
};

const ANYWHERE = /^(\*|0\.0\.0\.0(\/0)?|::\/0|internet|any)$/i;
const DATABASES: Record<number, string> = { 1433: 'SQL Server', 3306: 'MySQL', 5432: 'PostgreSQL', 6379: 'Redis', 27017: 'MongoDB' };

function openPorts(rule: Attrs, report: Report): void {
    if (known(rule.direction) !== 'Inbound' || known(rule.access) !== 'Allow' || /^icmp$/i.test(String(known(rule.protocol)))) { return; }
    const sources = [...list(rule.source_address_prefix), ...list(rule.source_address_prefixes)].map(known);
    if (!sources.some(s => ANYWHERE.test(String(s)))) { return; }
    const ranges = [...list(rule.destination_port_range), ...list(rule.destination_port_ranges)].filter(p => !isUnknown(p)).map(String);
    const open = (port: number) => ranges.some(r => { const [from, to = from] = r.split('-').map(Number); return port >= from && port <= to; });
    const where = `rule ${known(rule.name) ?? ''}`.trim();
    const fix = 'Allow only known addresses, or use Azure Bastion';
    if (ranges.includes('*') || ranges.includes('0-65535')) { report(`all-ports-${where}`, 'critical', `Every port is open to the internet (${where})`, 'Allow only the ports and addresses that are needed'); return; }
    if (open(3389)) { report(`rdp-${where}`, 'critical', `Remote Desktop is open to the internet (${where})`, fix); }
    if (open(22)) { report(`ssh-${where}`, 'critical', `SSH is open to the internet (${where})`, fix); }
    for (const [port, name] of Object.entries(DATABASES)) { if (open(Number(port))) { report(`db-${port}-${where}`, 'high', `${name} port ${port} is open to the internet (${where})`, 'Allow only the subnets that need the database'); } }
}

const firewallRule: Check = ({ get }, report) => {
    const [from, to] = [known(get('start_ip_address')), known(get('end_ip_address'))];
    if (from === '0.0.0.0' && to === '255.255.255.255') { report('db-open', 'critical', 'The database accepts the whole internet', 'Allow only known addresses, or use a private endpoint'); }
    else if (from === '0.0.0.0' && to === '0.0.0.0') { report('db-azure', 'medium', 'The database accepts all of Azure, other customers included', 'Use a private endpoint or a virtual network rule'); }
};

const CHECKS: [RegExp, Check[]][] = [
    [/^storage_account$/, [oldTls, (l, report) => {
        const open = l.get('allow_nested_items_to_be_public', 'allow_blob_public_access');
        // Public by default until provider version 5.
        if (isTrue(open) || ((open === undefined || open === null) && l.provider !== undefined && l.provider < 5)) { report('public-blobs', 'high', 'Containers may be made public', 'Set allow_nested_items_to_be_public = false'); }
        if (isFalse(l.get('https_traffic_only_enabled', 'enable_https_traffic_only'))) { report('http', 'high', 'Answers over plain HTTP', 'Set https_traffic_only_enabled = true'); }
        if (on(l.get('shared_access_key_enabled'))) { report('shared-key', 'low', 'Accepts account keys next to Entra ID', 'Set shared_access_key_enabled = false'); }
    }, publicNetwork('medium', l => denies(l.get('network_rules')) || l.pointedAtBy(/^azurerm_storage_account_network_rules$/))]],
    [/^key_vault$/, [(l, report) => {
        if (off(l.get('purge_protection_enabled'))) { report('purge', 'medium', 'Deleted secrets can be purged at once', 'Set purge_protection_enabled = true'); }
        if (off(l.get('rbac_authorization_enabled', 'enable_rbac_authorization'))) { report('rbac', 'low', 'Uses access policies instead of Azure RBAC', 'Set rbac_authorization_enabled = true'); }
    }, publicNetwork('medium', l => denies(l.get('network_acls')))]],
    [/^kubernetes_cluster$/, [(l, report) => {
        const ranges = l.get('api_server_access_profile');
        if (off(l.get('private_cluster_enabled')) && !ranges && !l.get('api_server_authorized_ip_ranges')) { report('api-server', 'medium', 'The Kubernetes API is reachable from the internet', 'Set private_cluster_enabled = true, or list authorized_ip_ranges'); }
        if (isFalse(l.get('role_based_access_control_enabled'))) { report('rbac', 'high', 'Kubernetes RBAC is off', 'Remove role_based_access_control_enabled = false'); }
        if (off(l.get('local_account_disabled'))) { report('local-accounts', 'low', 'Local admin accounts are on', 'Use Entra ID and set local_account_disabled = true'); }
        const policy = at(l.get('network_profile'), 'network_policy');
        if (!isUnknown(policy) && !policy) { report('network-policy', 'medium', 'Pods can all reach each other', 'Set network_policy in network_profile'); }
    }]],
    [/^(linux|windows)_(web|function)_app$|^app_service$|^function_app$/, [oldTls, webApp]],
    [/^(linux|windows)_virtual_machine(_scale_set)?$/, [(l, report) => {
        if (isFalse(l.get('disable_password_authentication'))) { report('password-login', 'high', 'Allows logging in with a password', 'Use SSH keys and remove disable_password_authentication = false'); }
        if (off(l.get('encryption_at_host_enabled'))) { report('host-encryption', 'low', 'Temporary disks and caches are not encrypted at the host', 'Set encryption_at_host_enabled = true'); }
    }]],
    [/^container_registry$/, [(l, report) => {
        if (isTrue(l.get('admin_enabled'))) { report('admin', 'medium', 'The admin account is on', 'Set admin_enabled = false and use managed identities'); }
        if (isTrue(l.get('anonymous_pull_enabled'))) { report('anonymous', 'medium', 'Anyone can pull images', 'Set anonymous_pull_enabled = false'); }
    }]],
    [/^cosmosdb_account$/, [oldTls, localAuth, publicNetwork('medium', l => !!l.get('ip_range_filter') || !!l.get('virtual_network_rule'))]],
    [/^redis_cache$/, [oldTls, publicNetwork('medium', l => !!l.get('subnet_id')), (l, report) => {
        if (isTrue(l.get('non_ssl_port_enabled', 'enable_non_ssl_port'))) { report('plain-port', 'high', 'The unencrypted port is open', 'Set non_ssl_port_enabled = false'); }
    }]],
    [/^(mssql_server|sql_server)$/, [oldTls, publicNetwork('medium'), (l, report) => {
        if (!l.get('azuread_administrator') && !l.pointedAtBy(/active_directory_administrator$/)) { report('entra-admin', 'medium', 'No Entra ID administrator', 'Add an azuread_administrator block'); }
    }]],
    [/^(postgresql|mysql)_flexible_server$/, [publicNetwork('medium', l => !!l.get('delegated_subnet_id') || l.get('public_network_access') === 'Disabled')]],
    [/^(mssql|sql|postgresql|mysql)(_flexible_server)?_firewall_rule$/, [firewallRule]],
    [/^(servicebus|eventhub)_namespace$|^cognitive_account$/, [oldTls, localAuth, publicNetwork('low', l => denies(l.get('network_rule_set', 'network_rulesets', 'network_acls')))]],
    [/^network_security_group$/, [(l, report) => list(l.get('security_rule')).forEach(rule => openPorts(rule, report))]],
    [/^network_security_rule$/, [(l, report) => openPorts(l.a, report)]],
    [/^application_gateway$/, [(l, report) => {
        const tier = known(at(l.get('sku'), 'tier')) ?? known(at(l.get('sku'), 'name'));
        if (tier && !/^WAF/i.test(String(tier))) { report('waf', 'medium', 'No web application firewall', 'Use the WAF_v2 tier'); }
    }]],
    [/^subnet$/, [(l, report) => {
        const name = String(known(l.a.name) ?? '');
        if (!/^(Gateway|AzureFirewall|AzureFirewallManagement|AzureBastion|RouteServer)Subnet$/.test(name) && !l.a.delegation
            && !l.pointedAtBy(/^azurerm_subnet_network_security_group_association$/)) { report('no-nsg', 'low', 'No network security group', 'Attach one with azurerm_subnet_network_security_group_association'); }
    }]],
];

/** The advice speaks Terraform; these are the same settings in Bicep and ARM. */
const ARM_NAMES: [string, string][] = [
    ['public_network_access_enabled = false', "publicNetworkAccess to 'Disabled'"], ['ftps_state = "Disabled" in site_config', "ftpsState to 'Disabled' in siteConfig"],
    ['remote_debugging_enabled = false in site_config', 'remoteDebuggingEnabled to false in siteConfig'], ['https_traffic_only_enabled = true', 'supportsHttpsTrafficOnly to true'],
    ['https_only = true', 'httpsOnly to true'], ['allow_nested_items_to_be_public = false', 'allowBlobPublicAccess to false'], ['shared_access_key_enabled = false', 'allowSharedKeyAccess to false'],
    ['purge_protection_enabled = true', 'enablePurgeProtection to true'], ['rbac_authorization_enabled = true', 'enableRbacAuthorization to true'], ['private_cluster_enabled = true', 'enablePrivateCluster to true'],
    ['list authorized_ip_ranges', 'list authorizedIPRanges'], ['Remove role_based_access_control_enabled = false', 'Set enableRBAC to true'], ['local_account_disabled = true', 'disableLocalAccounts to true'],
    ['network_policy in network_profile', 'networkPolicy in networkProfile'], ['remove disable_password_authentication = false', 'set disablePasswordAuthentication to true'], ['encryption_at_host_enabled = true', 'encryptionAtHost to true'],
    ['admin_enabled = false', 'adminUserEnabled to false'], ['anonymous_pull_enabled = false', 'anonymousPullEnabled to false'], ['non_ssl_port_enabled = false', 'enableNonSslPort to false'],
    ['Add an azuread_administrator block', 'Set administrators on the server'], ['Attach one with azurerm_subnet_network_security_group_association', 'Set networkSecurityGroup on the subnet'],
    ['Add an identity block', 'Set identity'], ['a sensitive variable without a default', 'a @secure() parameter without a default'],
];
const inArmNames = (fix: string) => ARM_NAMES.reduce((text, [from, to]) => text.replace(from, to), fix);

const SECRETS = /^(administrator_login_password|administrator_password|admin_password|password)$/;

export function findings(project: Project): Finding[] {
    const out = new Map<string, Finding>();
    const pointers = new Map<string, Set<string>>();
    for (const r of project.resources) { for (const { to } of r.refs) { (pointers.get(to) ?? pointers.set(to, new Set()).get(to)!).add(r.type); } }
    const provider = Number(/\d+/.exec(project.providers.find(p => p.name === 'azurerm')?.version ?? '')?.[0] ?? NaN);

    for (const r of project.resources) {
        const type = r.type.replace(/^azurerm_/, '');
        for (const { attrs: a } of r.instances) {
            const look: Look = {
                r, a, project, provider: Number.isNaN(provider) ? undefined : provider,
                get: (...names) => a[names.find(n => a[n] !== undefined && a[n] !== null) ?? names[0]],
                pointedAtBy: re => [...pointers.get(r.address) ?? []].some(t => re.test(t)),
            };
            const report: Report = (id, severity, title, fix) => { out.set(`${r.address}|${id}`, { address: r.address, id, severity, title, fix }); };
            for (const [re, checks] of CHECKS) { if (re.test(type)) { checks.forEach(check => check(look, report)); } }
            for (const [k, v] of Object.entries(a)) {
                if (SECRETS.test(k) && typeof v === 'string' && v) { report('secret', 'high', `${k.replace(/_/g, ' ').replace(/^a/, 'A').replace(/^p/, 'P')} is readable in the code`, 'Take it from a Key Vault or from a sensitive variable without a default'); }
            }
        }
    }
    if (project.language !== 'terraform') { out.forEach(f => { f.fix = inArmNames(f.fix); }); }
    return [...out.values()].sort((x, y) => SEVERITIES.indexOf(x.severity) - SEVERITIES.indexOf(y.severity) || x.address.localeCompare(y.address));
}

/** Types that take tags, from the azurerm provider documentation. */
const TAGGABLE = new Set<string>((JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'taggable.json'), 'utf8')) as string[]).map(t => `azurerm_${t}`));

/** Required tags a resource lacks. Azure compares tag names without looking at case. */
export function missingTags(r: Resource, required: string[]): string[] {
    if (!TAGGABLE.has(r.type)) { return []; }
    return required.filter(tag => r.instances.some(({ attrs }) => {
        const tags = attrs.tags;
        return !isUnknown(tags) && !Object.keys(tags ?? {}).some(k => k.toLowerCase() === tag.toLowerCase());
    }));
}
