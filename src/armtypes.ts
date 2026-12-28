/**
 * Bicep and ARM name things differently from Terraform. This table turns an ARM resource into the azurerm
 * names that the price rules, the checks and the map know, so there is one set of rules for all of them.
 */
import { Unknown, isKnown } from './hcl';
import { Attrs, known, list } from './terraform';

interface Described { type: string; attrs: Attrs; notes: string[] }
type Get = (path: string) => any;
type Mapping = string | ((p: Get, body: any, note: (text: string) => void) => { type: string } & Attrs);

/** Reads "a.b.c" from a value; what lies under an unknown is unknown, what is missing is undefined. */
const reader = (from: any): Get => path => path.split('.').reduce((v, k) => v instanceof Unknown ? v : isKnown(v) && typeof v === 'object' ? list(v)[0]?.[k] ?? undefined : undefined, from);
const each = (v: any, map: (p: Get, item: any) => any): any => v instanceof Unknown ? v : v === undefined || v === null ? undefined : list(v).map(x => map(reader(x), x));
const not = (v: any) => isKnown(v) ? String(v) !== 'true' : v;
const divided = (v: any, by: number) => isKnown(v) ? Number(v) / by : v;
/** 'Enabled' or 'Disabled' as a boolean. */
const enabled = (v: any) => isKnown(v) ? /^enabled$/i.test(String(v)) : v;
const text = (v: any) => String(known(v) ?? '');

const publicAccess = (p: Get) => ({ public_network_access_enabled: enabled(p('properties.publicNetworkAccess')) });
const acls = (p: Get, at = 'properties.networkAcls') => { const v = p(at); return isKnown(v) ? { default_action: p(`${at}.defaultAction`) } : v; };
const tls = (p: Get, at = 'properties.minimumTlsVersion') => ({ minimum_tls_version: p(at) });

function machine(at: string, scaleSet: boolean): Mapping {
    return (p, _body, note) => {
        const get: Get = path => p(at + path);
        const disk = get('storageProfile.osDisk');
        const image = `${text(get('storageProfile.imageReference.publisher'))} ${text(get('storageProfile.imageReference.offer'))}`;
        const os = text(get('storageProfile.osDisk.osType')).toLowerCase();
        const windows = os ? os === 'windows' : !!get('osProfile.windowsConfiguration') || /windows/i.test(image);
        if (!os && !windows && !get('osProfile.linuxConfiguration') && !image.trim()) { note('The code does not say which system it runs: counted as Linux'); }
        const kind = get('storageProfile.osDisk.managedDisk.storageAccountType');
        if (kind === undefined) { note('OS disk type not set: counted as Standard HDD'); }
        const data = each(get('storageProfile.dataDisks'), d => d);
        const password = get('osProfile.linuxConfiguration.disablePasswordAuthentication');
        return {
            type: `azurerm_${windows ? 'windows' : 'linux'}_virtual_machine${scaleSet ? '_scale_set' : ''}`,
            ...(scaleSet ? { sku: p('sku.name'), instances: p('sku.capacity') } : { size: p('properties.hardwareProfile.vmSize') }),
            priority: get('priority'), license_type: get('licenseType'), admin_password: get('osProfile.adminPassword'),
            encryption_at_host_enabled: get('securityProfile.encryptionAtHost'),
            // Azure allows passwords on Linux unless the template says otherwise.
            disable_password_authentication: windows ? undefined : password ?? (get('osProfile') === undefined ? undefined : false),
            source_image_reference: { publisher: get('storageProfile.imageReference.publisher') },
            os_disk: { storage_account_type: kind ?? 'Standard_LRS', disk_size_gb: isKnown(disk) ? get('storageProfile.osDisk.diskSizeGB') : disk, diff_disk_settings: get('storageProfile.osDisk.diffDiskSettings') },
            // An attached disk is a resource of its own and is priced there.
            data_disk: isKnown(data) ? data.filter((d: Get) => !/^attach$/i.test(text(d('createOption'))) && !d('managedDisk.id')).map((d: Get) => ({ storage_account_type: d('managedDisk.storageAccountType'), disk_size_gb: d('diskSizeGB') })) : undefined,
        };
    };
}

const pool = (p: Get, at = '') => ({
    name: p(at ? `${at}name` : 'name'), vm_size: p(`${at}vmSize`), node_count: p(`${at}count`), min_count: p(`${at}minCount`), max_count: p(`${at}maxCount`), auto_scaling_enabled: p(`${at}enableAutoScaling`),
    os_type: p(`${at}osType`), os_disk_type: p(`${at}osDiskType`), os_disk_size_gb: p(`${at}osDiskSizeGB`), priority: p(`${at}scaleSetPriority`),
});

const rule = (p: Get) => ({
    name: p('name'), direction: p('properties.direction'), access: p('properties.access'), protocol: p('properties.protocol'),
    source_address_prefix: p('properties.sourceAddressPrefix'), source_address_prefixes: p('properties.sourceAddressPrefixes'),
    destination_port_range: p('properties.destinationPortRange'), destination_port_ranges: p('properties.destinationPortRanges'),
});

const DTU: Record<string, Record<number, string>> = {
    standard: { 10: 'S0', 20: 'S1', 50: 'S2', 100: 'S3', 200: 'S4', 400: 'S6', 800: 'S7', 1600: 'S9', 3000: 'S12' },
    premium: { 125: 'P1', 250: 'P2', 500: 'P4', 1000: 'P6', 1750: 'P11', 4000: 'P15' },
};
/** GP_Gen5 with capacity 2 is what Terraform calls GP_Gen5_2; Standard with 20 DTU is S1. */
function databaseSize(p: Get): any {
    const name = p('sku.name'), size = p('sku.capacity');
    if (!isKnown(name)) { return name; }
    if (/^(standard|premium)$/i.test(name)) { return isKnown(size) ? DTU[name.toLowerCase()][size] ?? `${name} ${size}` : /^s/i.test(name) ? 'S0' : 'P1'; }
    if (/^(GP|BC|HS)_/.test(name) && !/_\d+$/.test(name)) { return isKnown(size) ? `${name}_${size}` : new Unknown(`${name} without a number of vCores`); }
    return name;
}

const throughput = (type: string): Mapping => p => ({ type, throughput: p('properties.options.throughput'), autoscale_settings: { max_throughput: p('properties.options.autoscaleSettings.maxThroughput') } });
const flexible = (type: string, mysql: boolean): Mapping => p => {
    const tier = { burstable: 'B', generalpurpose: 'GP', memoryoptimized: 'MO', businesscritical: 'MO' }[text(p('sku.tier')).toLowerCase()];
    const name = p('sku.name'), gb = p('properties.storage.storageSizeGB'), ha = p('properties.highAvailability.mode');
    return {
        type, sku_name: isKnown(name) ? `${tier}_${name}` : name, ...(mysql ? { storage: { size_gb: gb } } : { storage_mb: isKnown(gb) ? gb * 1024 : gb }),
        high_availability: isKnown(ha) && !/^disabled$/i.test(ha) ? { mode: ha } : undefined, version: p('properties.version'),
        administrator_password: p('properties.administratorLoginPassword'), delegated_subnet_id: p('properties.network.delegatedSubnetResourceId'),
        public_network_access: p('properties.network.publicNetworkAccess'),
    };
};
const messaging = (type: string): Mapping => p => ({
    type, sku: p('sku.name') ?? 'Standard', capacity: p('sku.capacity'), dedicated_cluster_id: p('properties.clusterArmId'),
    local_authentication_enabled: not(p('properties.disableLocalAuth')), ...tls(p), ...publicAccess(p),
});

/** ARM type in lower case, without "microsoft.". A text is a plain rename. */
const TYPES: Record<string, Mapping> = {
    'compute/virtualmachines': machine('properties.', false),
    'compute/virtualmachinescalesets': machine('properties.virtualMachineProfile.', true),
    'compute/virtualmachines/extensions': 'virtual_machine_extension', 'compute/virtualmachines/runcommands': 'virtual_machine_run_command',
    'compute/disks': p => ({ type: 'managed_disk', storage_account_type: p('sku.name') ?? 'Standard_LRS', disk_size_gb: p('properties.diskSizeGB'), disk_iops_read_write: p('properties.diskIOPSReadWrite'), disk_mbps_read_write: p('properties.diskMBpsReadWrite') }),
    'compute/availabilitysets': 'availability_set', 'compute/proximityplacementgroups': 'proximity_placement_group', 'compute/sshpublickeys': 'ssh_public_key',
    'compute/diskencryptionsets': 'disk_encryption_set', 'compute/galleries': 'shared_image_gallery', 'compute/galleries/images': 'shared_image', 'compute/images': 'image',

    'containerservice/managedclusters': p => ({
        type: 'kubernetes_cluster', sku_tier: p('sku.tier'), kubernetes_version: p('properties.kubernetesVersion'), default_node_pool: pool(p, 'properties.agentPoolProfiles.'),
        network_profile: { outbound_type: p('properties.networkProfile.outboundType'), load_balancer_sku: p('properties.networkProfile.loadBalancerSku'), network_policy: p('properties.networkProfile.networkPolicy') },
        private_cluster_enabled: p('properties.apiServerAccessProfile.enablePrivateCluster'), api_server_authorized_ip_ranges: p('properties.apiServerAccessProfile.authorizedIPRanges'),
        role_based_access_control_enabled: p('properties.enableRBAC'), local_account_disabled: p('properties.disableLocalAccounts'),
    }),
    'containerservice/managedclusters/agentpools': p => ({ type: 'kubernetes_cluster_node_pool', ...pool(p, 'properties.'), name: p('name') }),
    'containerinstance/containergroups': p => ({
        type: 'container_group', os_type: p('properties.osType'),
        container: each(p('properties.containers'), c => ({ cpu: c('properties.resources.requests.cpu'), memory: c('properties.resources.requests.memoryInGB') })),
    }),
    'containerregistry/registries': p => ({ type: 'container_registry', sku: p('sku.name'), admin_enabled: p('properties.adminUserEnabled'), anonymous_pull_enabled: p('properties.anonymousPullEnabled'), ...publicAccess(p) }),
    'containerregistry/registries/replications': 'container_registry_replication',
    'app/managedenvironments': p => ({ type: 'container_app_environment', workload_profile: each(p('properties.workloadProfiles'), w => ({ workload_profile_type: w('workloadProfileType'), minimum_count: w('minimumCount') })) }),
    'app/containerapps': p => ({
        type: 'container_app', ingress: p('properties.configuration.ingress'),
        template: { min_replicas: p('properties.template.scale.minReplicas'), container: each(p('properties.template.containers'), c => ({ cpu: c('resources.cpu'), memory: c('resources.memory') })) },
    }),

    'web/serverfarms': (p, body) => ({
        type: 'service_plan', sku_name: p('sku.name'), worker_count: p('sku.capacity'),
        os_type: String(known(p('properties.reserved'))) === 'true' || /linux/i.test(text(body.kind)) ? 'Linux' : 'Windows',
    }),
    'web/sites': (p, body) => {
        const kind = text(body.kind), os = /linux/i.test(kind) || String(known(p('properties.reserved'))) === 'true' ? 'linux' : 'windows';
        return {
            type: /workflowapp/i.test(kind) ? 'logic_app_standard' : `${os}_${/functionapp/i.test(kind) ? 'function' : 'web'}_app`, https_only: p('properties.httpsOnly'),
            site_config: { minimum_tls_version: p('properties.siteConfig.minTlsVersion'), ftps_state: p('properties.siteConfig.ftpsState'), remote_debugging_enabled: p('properties.siteConfig.remoteDebuggingEnabled') },
        };
    },
    'web/sites/slots': (_p, body) => ({ type: /linux/i.test(text(body.kind)) ? 'linux_web_app_slot' : 'windows_web_app_slot' }),
    'web/sites/config': 'app_service_config', 'web/sites/extensions': 'app_service_extension', 'web/sites/sourcecontrols': 'app_service_source_control',
    'web/sites/hostnamebindings': 'app_service_custom_hostname_binding', 'web/sites/basicpublishingcredentialspolicies': 'app_service_publishing_policy', 'web/certificates': 'app_service_certificate',
    'web/sites/networkconfig': 'app_service_virtual_network_swift_connection',
    'web/staticsites': p => ({ type: 'static_web_app', sku_tier: p('sku.tier') ?? p('sku.name') }),

    'network/virtualnetworks': p => ({ type: 'virtual_network', address_space: p('properties.addressSpace.addressPrefixes') }),
    'network/virtualnetworks/subnets': p => ({ type: 'subnet', address_prefixes: p('properties.addressPrefixes') ?? p('properties.addressPrefix'), delegation: list(known(p('properties.delegations'))).length ? true : undefined }),
    'network/virtualnetworks/virtualnetworkpeerings': 'virtual_network_peering',
    'network/networksecuritygroups': p => ({ type: 'network_security_group', security_rule: each(p('properties.securityRules'), rule) }),
    'network/networksecuritygroups/securityrules': p => ({ type: 'network_security_rule', ...rule(p) }),
    'network/applicationsecuritygroups': 'application_security_group', 'network/networkinterfaces': 'network_interface', 'network/routetables': 'route_table', 'network/routetables/routes': 'route',
    'network/ipgroups': 'ip_group', 'network/networkwatchers': 'network_watcher', 'network/networkwatchers/flowlogs': 'network_watcher_flow_log', 'network/localnetworkgateways': 'local_network_gateway',
    'network/publicipaddresses': p => ({ type: 'public_ip', sku: p('sku.name') ?? 'Basic', sku_tier: p('sku.tier'), allocation_method: p('properties.publicIPAllocationMethod') ?? 'Dynamic' }),
    'network/publicipprefixes': p => ({ type: 'public_ip_prefix', prefix_length: p('properties.prefixLength') }),
    'network/loadbalancers': p => ({ type: 'lb', sku: p('sku.name') ?? 'Basic', sku_tier: p('sku.tier') }),
    'network/loadbalancers/loadbalancingrules': 'lb_rule', 'network/loadbalancers/outboundrules': 'lb_outbound_rule',
    'network/applicationgateways': p => ({
        type: 'application_gateway', sku: { name: p('properties.sku.name'), tier: p('properties.sku.tier'), capacity: p('properties.sku.capacity') },
        autoscale_configuration: isKnown(p('properties.autoscaleConfiguration')) ? { min_capacity: p('properties.autoscaleConfiguration.minCapacity') } : p('properties.autoscaleConfiguration'),
    }),
    'network/applicationgatewaywebapplicationfirewallpolicies': 'web_application_firewall_policy', 'network/frontdoorwebapplicationfirewallpolicies': 'cdn_frontdoor_firewall_policy',
    'network/virtualnetworkgateways': p => ({ type: 'virtual_network_gateway', sku: p('properties.sku.name'), gateway_type: p('properties.gatewayType'), type_: p('properties.gatewayType') }),
    'network/connections': 'virtual_network_gateway_connection',
    'network/azurefirewalls': p => ({ type: 'firewall', sku_tier: p('properties.sku.tier'), sku_name: p('properties.sku.name') }),
    'network/firewallpolicies': 'firewall_policy', 'network/firewallpolicies/rulecollectiongroups': 'firewall_policy_rule_collection_group',
    'network/bastionhosts': p => ({ type: 'bastion_host', sku: p('sku.name') ?? 'Standard', scale_units: p('properties.scaleUnits') }),
    'network/natgateways': 'nat_gateway', 'network/privateendpoints': 'private_endpoint', 'network/privateendpoints/privatednszonegroups': 'private_dns_zone_group_assignment',
    'network/privatelinkservices': 'private_link_service', 'network/privatednszones': 'private_dns_zone', 'network/privatednszones/virtualnetworklinks': 'private_dns_zone_virtual_network_link',
    'network/dnszones': 'dns_zone', 'network/ddosprotectionplans': 'network_ddos_protection_plan', 'network/trafficmanagerprofiles': 'traffic_manager_profile',
    'network/virtualwans': 'virtual_wan', 'network/virtualhubs': 'virtual_hub', 'network/virtualhubs/hubvirtualnetworkconnections': 'virtual_hub_connection', 'network/vpngateways': 'vpn_gateway',
    'cdn/profiles': p => ({ type: /FrontDoor/i.test(text(p('sku.name'))) ? 'cdn_frontdoor_profile' : 'cdn_profile', sku_name: p('sku.name') }),
    'cdn/profiles/endpoints': 'cdn_endpoint',

    'sql/servers': p => ({ type: 'mssql_server', administrator_login_password: p('properties.administratorLoginPassword'), azuread_administrator: p('properties.administrators'), ...tls(p, 'properties.minimalTlsVersion'), ...publicAccess(p) }),
    'sql/servers/databases': p => ({
        type: 'mssql_database', sku_name: databaseSize(p), max_size_gb: divided(p('properties.maxSizeBytes'), 2 ** 30), zone_redundant: p('properties.zoneRedundant'),
        license_type: p('properties.licenseType'), read_replica_count: p('properties.highAvailabilityReplicaCount'), elastic_pool_id: p('properties.elasticPoolId'),
    }),
    'sql/servers/elasticpools': p => ({
        type: 'mssql_elasticpool', sku: { name: p('sku.name'), tier: p('sku.tier'), capacity: p('sku.capacity'), family: p('sku.family') },
        max_size_gb: divided(p('properties.maxSizeBytes'), 2 ** 30), zone_redundant: p('properties.zoneRedundant'), license_type: p('properties.licenseType'),
    }),
    'sql/servers/firewallrules': p => ({ type: 'mssql_firewall_rule', start_ip_address: p('properties.startIpAddress'), end_ip_address: p('properties.endIpAddress') }),
    'sql/servers/virtualnetworkrules': 'mssql_virtual_network_rule', 'sql/servers/administrators': 'mssql_active_directory_administrator',
    'sql/managedinstances': p => ({ type: 'mssql_managed_instance', sku_name: p('sku.name'), vcores: p('properties.vCores') ?? p('sku.capacity'), storage_size_in_gb: p('properties.storageSizeInGB'), zone_redundant_enabled: p('properties.zoneRedundant'), license_type: p('properties.licenseType'), administrator_login_password: p('properties.administratorLoginPassword') }),
    'dbforpostgresql/flexibleservers': flexible('postgresql_flexible_server', false), 'dbformysql/flexibleservers': flexible('mysql_flexible_server', true),
    'dbforpostgresql/flexibleservers/databases': 'postgresql_flexible_server_database', 'dbformysql/flexibleservers/databases': 'mysql_flexible_server_database',
    'dbforpostgresql/flexibleservers/configurations': 'postgresql_flexible_server_configuration', 'dbformysql/flexibleservers/configurations': 'mysql_flexible_server_configuration',
    'dbforpostgresql/flexibleservers/administrators': 'postgresql_flexible_server_active_directory_administrator',
    'dbforpostgresql/flexibleservers/firewallrules': p => ({ type: 'postgresql_flexible_server_firewall_rule', start_ip_address: p('properties.startIpAddress'), end_ip_address: p('properties.endIpAddress') }),
    'dbformysql/flexibleservers/firewallrules': p => ({ type: 'mysql_flexible_server_firewall_rule', start_ip_address: p('properties.startIpAddress'), end_ip_address: p('properties.endIpAddress') }),
    'documentdb/databaseaccounts': p => ({
        type: 'cosmosdb_account', geo_location: each(p('properties.locations'), l => ({ location: l('locationName'), zone_redundant: l('isZoneRedundant') })), capabilities: each(p('properties.capabilities'), c => ({ name: c('name') })),
        free_tier_enabled: p('properties.enableFreeTier'), multiple_write_locations_enabled: p('properties.enableMultipleWriteLocations'), local_authentication_disabled: p('properties.disableLocalAuth'),
        ip_range_filter: list(known(p('properties.ipRules'))).length ? true : undefined, virtual_network_rule: list(known(p('properties.virtualNetworkRules'))).length ? true : undefined, ...tls(p, 'properties.minimalTlsVersion'), ...publicAccess(p),
    }),
    'documentdb/databaseaccounts/sqldatabases': throughput('cosmosdb_sql_database'), 'documentdb/databaseaccounts/sqldatabases/containers': throughput('cosmosdb_sql_container'),
    'documentdb/databaseaccounts/mongodbdatabases': throughput('cosmosdb_mongo_database'), 'documentdb/databaseaccounts/mongodbdatabases/collections': throughput('cosmosdb_mongo_collection'),
    'documentdb/databaseaccounts/tables': throughput('cosmosdb_table'), 'documentdb/databaseaccounts/gremlindatabases': throughput('cosmosdb_gremlin_database'), 'documentdb/databaseaccounts/gremlindatabases/graphs': throughput('cosmosdb_gremlin_graph'),
    'documentdb/databaseaccounts/cassandrakeyspaces': throughput('cosmosdb_cassandra_keyspace'), 'documentdb/databaseaccounts/cassandrakeyspaces/tables': throughput('cosmosdb_cassandra_table'),
    'documentdb/databaseaccounts/sqlroleassignments': 'cosmosdb_sql_role_assignment', 'documentdb/databaseaccounts/sqlroledefinitions': 'cosmosdb_sql_role_definition',
    'cache/redis': p => ({
        type: 'redis_cache', sku_name: p('properties.sku.name'), family: p('properties.sku.family'), capacity: p('properties.sku.capacity'), shard_count: p('properties.shardCount'),
        replicas_per_primary: p('properties.replicasPerPrimary') ?? p('properties.replicasPerMaster'), non_ssl_port_enabled: p('properties.enableNonSslPort'), subnet_id: p('properties.subnetId'), ...tls(p), ...publicAccess(p),
    }),
    'cache/redisenterprise': 'redis_enterprise_cluster', 'cache/redisenterprise/databases': 'redis_enterprise_database',

    'storage/storageaccounts': (p, body) => {
        const [, tier, copies] = /^(Standard|Premium)(?:V2)?_(\w+)$/i.exec(text(p('sku.name'))) ?? [];
        return {
            type: 'storage_account', account_tier: tier ?? p('sku.name'), account_replication_type: copies ?? p('sku.name'), account_kind: body.kind, access_tier: p('properties.accessTier'), is_hns_enabled: p('properties.isHnsEnabled'),
            allow_nested_items_to_be_public: p('properties.allowBlobPublicAccess'), https_traffic_only_enabled: p('properties.supportsHttpsTrafficOnly'), shared_access_key_enabled: p('properties.allowSharedKeyAccess'),
            network_rules: acls(p), ...tls(p), ...publicAccess(p),
        };
    },
    'storage/storageaccounts/blobservices': 'storage_blob_service', 'storage/storageaccounts/blobservices/containers': 'storage_container', 'storage/storageaccounts/fileservices': 'storage_file_service',
    'storage/storageaccounts/fileservices/shares': 'storage_share', 'storage/storageaccounts/queueservices': 'storage_queue_service', 'storage/storageaccounts/queueservices/queues': 'storage_queue',
    'storage/storageaccounts/tableservices': 'storage_table_service', 'storage/storageaccounts/tableservices/tables': 'storage_table', 'storage/storageaccounts/managementpolicies': 'storage_management_policy',
    'netapp/netappaccounts': 'netapp_account', 'netapp/netappaccounts/capacitypools': p => ({ type: 'netapp_pool', service_level: p('properties.serviceLevel'), size_in_tb: divided(p('properties.size'), 2 ** 40) }),
    'netapp/netappaccounts/capacitypools/volumes': 'netapp_volume',

    'devices/iothubs': p => ({ type: 'iothub', sku: { name: p('sku.name'), capacity: p('sku.capacity') } }),
    'servicebus/namespaces': messaging('servicebus_namespace'), 'servicebus/namespaces/queues': 'servicebus_queue', 'servicebus/namespaces/topics': 'servicebus_topic', 'servicebus/namespaces/topics/subscriptions': 'servicebus_subscription',
    'servicebus/namespaces/authorizationrules': 'servicebus_namespace_authorization_rule',
    'eventhub/namespaces': messaging('eventhub_namespace'), 'eventhub/clusters': 'eventhub_cluster', 'eventhub/namespaces/eventhubs': 'eventhub', 'eventhub/namespaces/eventhubs/consumergroups': 'eventhub_consumer_group',
    'eventhub/namespaces/authorizationrules': 'eventhub_namespace_authorization_rule',
    'eventgrid/topics': 'eventgrid_topic', 'eventgrid/systemtopics': 'eventgrid_system_topic', 'eventgrid/domains': 'eventgrid_domain', 'eventgrid/eventsubscriptions': 'eventgrid_event_subscription', 'eventgrid/systemtopics/eventsubscriptions': 'eventgrid_system_topic_event_subscription',
    'apimanagement/service': p => { const name = p('sku.name'); return { type: 'api_management', sku_name: isKnown(name) ? `${name}_${known(p('sku.capacity')) ?? 1}` : name }; },
    'search/searchservices': p => ({ type: 'search_service', sku: p('sku.name'), replica_count: p('properties.replicaCount'), partition_count: p('properties.partitionCount') }),
    'signalrservice/signalr': p => ({ type: 'signalr_service', sku: { name: p('sku.name') ?? 'Standard_S1', capacity: p('sku.capacity') } }),
    'logic/workflows': 'logic_app_workflow', 'datafactory/factories': 'data_factory', 'automation/automationaccounts': 'automation_account', 'communication/communicationservices': 'communication_service',
    'appconfiguration/configurationstores/keyvalues': 'app_configuration_key',

    'keyvault/vaults': p => ({ type: 'key_vault', sku_name: p('properties.sku.name'), purge_protection_enabled: p('properties.enablePurgeProtection'), rbac_authorization_enabled: p('properties.enableRbacAuthorization'), network_acls: acls(p), ...publicAccess(p) }),
    'keyvault/vaults/secrets': 'key_vault_secret', 'keyvault/vaults/keys': 'key_vault_key', 'keyvault/vaults/accesspolicies': 'key_vault_access_policy', 'keyvault/managedhsms': 'key_vault_managed_hardware_security_module',
    'managedidentity/userassignedidentities': 'user_assigned_identity', 'managedidentity/userassignedidentities/federatedidentitycredentials': 'federated_identity_credential',
    'authorization/roleassignments': 'role_assignment', 'authorization/roledefinitions': 'role_definition', 'authorization/policyassignments': 'policy_assignment', 'authorization/policydefinitions': 'policy_definition',
    'authorization/policysetdefinitions': 'policy_set_definition', 'authorization/locks': 'management_lock', 'management/managementgroups': 'management_group', 'resources/resourcegroups': 'resource_group', 'consumption/budgets': 'consumption_budget',

    'cognitiveservices/accounts': p => ({ type: 'cognitive_account', sku_name: p('sku.name'), local_auth_enabled: not(p('properties.disableLocalAuth')), network_acls: acls(p), ...publicAccess(p) }),
    'cognitiveservices/accounts/deployments': 'cognitive_deployment', 'cognitiveservices/accounts/projects': 'cognitive_project', 'machinelearningservices/workspaces': 'machine_learning_workspace', 'databricks/workspaces': 'databricks_workspace', 'synapse/workspaces': 'synapse_workspace', 'batch/batchaccounts': 'batch_account',

    'operationalinsights/workspaces': p => ({ type: 'log_analytics_workspace', sku: p('properties.sku.name') }), 'operationalinsights/workspaces/tables': 'log_analytics_workspace_table', 'operationsmanagement/solutions': 'log_analytics_solution',
    'insights/components': 'application_insights', 'insights/actiongroups': 'monitor_action_group', 'insights/metricalerts': 'monitor_metric_alert', 'insights/activitylogalerts': 'monitor_activity_log_alert',
    'insights/scheduledqueryrules': 'monitor_scheduled_query_rules_alert', 'insights/diagnosticsettings': 'monitor_diagnostic_setting', 'insights/autoscalesettings': 'monitor_autoscale_setting',
    'insights/datacollectionrules': 'monitor_data_collection_rule', 'insights/datacollectionendpoints': 'monitor_data_collection_endpoint', 'insights/datacollectionruleassociations': 'monitor_data_collection_rule_association', 'insights/workbooks': 'application_insights_workbook',
    'portal/dashboards': 'portal_dashboard',
    'recoveryservices/vaults': 'recovery_services_vault', 'recoveryservices/vaults/backuppolicies': 'backup_policy_vm', 'recoveryservices/vaults/backupconfig': 'recovery_services_vault_config', 'dataprotection/backupvaults': 'data_protection_backup_vault',
    'recoveryservices/vaults/backupfabrics/protectioncontainers/protecteditems': p => ({ type: /virtualMachines/i.test(text(p('properties.protectedItemType'))) ? 'backup_protected_vm' : 'recovery_services_item' }),
};

/** Parts of another resource that do have a price of their own, and no rule yet. */
const PAID_PART = /\/(computes|sqlpools|bigdatapools|jobagents|pools|nodetypes|integrationruntimes|agentpools|instances|volumegroups|onlineendpoints|deployments|gateways|hosts|clusters|datastores\/volumes|privateclouds)$/;

export function describe(armType: string, body: any): Described {
    const key = armType.toLowerCase().replace(/^microsoft\./, '');
    const mapping = Object.prototype.hasOwnProperty.call(TYPES, key) ? TYPES[key] : undefined;
    const notes: string[] = [];
    const common: Attrs = { name: body.name, location: body.location, tags: body.tags, identity: body.identity };
    if (typeof mapping === 'function') {
        const { type, type_, ...attrs } = mapping(reader(body), body, text => notes.push(text));
        if (type_ !== undefined) { attrs.type = type_; }
        return { type: type.startsWith('azurerm_') ? type : `azurerm_${type}`, attrs: { ...common, ...attrs }, notes };
    }
    // Types without a mapping keep their own name, so that no rule matches them by accident.
    const names = armType.split('/').slice(1).map(n => n.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase());
    const part = names.length > 1 && !PAID_PART.test(key);
    return { type: mapping ? `azurerm_${mapping}` : `${part ? 'arm_part' : 'arm'}_${names.join('_')}`, attrs: common, notes };
}

/** Parts that ARM writes inside their parent and that are resources of their own on the map. */
export const INLINE: Record<string, [path: string, child: string][]> = {
    'microsoft.network/virtualnetworks': [['subnets', 'subnets'], ['virtualNetworkPeerings', 'virtualNetworkPeerings']],
    'microsoft.network/loadbalancers': [['loadBalancingRules', 'loadBalancingRules'], ['outboundRules', 'outboundRules']],
    'microsoft.containerservice/managedclusters': [['agentPoolProfiles', 'agentPools']],
};
