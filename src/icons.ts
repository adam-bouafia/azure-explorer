/** Which official Azure icon and which plain name belong to a Terraform resource type. */
import * as fs from 'fs';
import * as path from 'path';

/** Longest matching prefix wins, so `mssql_managed_` beats `mssql_`. Types without the azurerm_ prefix. */
const ICONS: Record<string, string> = {
    // Compute
    virtual_machine: 'Virtual-Machine', linux_virtual_machine: 'Virtual-Machine', windows_virtual_machine: 'Virtual-Machine',
    virtual_machine_scale_set: 'VM-Scale-Sets', linux_virtual_machine_scale_set: 'VM-Scale-Sets', windows_virtual_machine_scale_set: 'VM-Scale-Sets',
    orchestrated_virtual_machine_scale_set: 'VM-Scale-Sets', availability_set: 'Availability-Sets', managed_disk: 'Disks', snapshot: 'Disks-Snapshots',
    disk_encryption_set: 'Disk-Encryption-Sets', disk_pool: 'Disk-Pool', image: 'Images', shared_image: 'Azure-Compute-Galleries',
    gallery_application: 'VM-App-Definitions', ssh_public_key: 'SSH-Keys', proximity_placement_group: 'Proximity-Placement-Groups',
    dedicated_host: 'Hosts', dedicated_host_group: 'Host-Groups', capacity_reservation: 'Capacity-Reservation-Groups', batch_: 'Batch-Accounts',
    virtual_desktop_host_pool: 'Host-Pools', virtual_desktop_application_group: 'Application-Group', virtual_desktop_workspace: 'Workspaces',
    virtual_desktop_: 'Azure-Virtual-Desktop', vmware_: 'Azure-VMware-Solution', service_fabric_: 'Service-Fabric-Clusters',
    dev_test_: 'DevTest-Labs', dev_center: 'Microsoft-Dev-Box', maintenance_: 'Maintenance-Configuration', stack_hci_: 'Azure-Local',
    // Containers
    kubernetes_: 'Kubernetes-Services', kubernetes_fleet_: 'Kubernetes-Fleet-Manager', arc_kubernetes_: 'Arc-Kubernetes', arc_machine: 'Arc-Machines',
    redhat_openshift_cluster: 'Azure-Red-Hat-OpenShift', container_registry: 'Container-Registries', container_group: 'Container-Instances',
    container_app: 'Worker-Container-App', container_app_environment: 'Container-Apps-Environments',
    // Web
    service_plan: 'App-Service-Plans', app_service_plan: 'App-Service-Plans', app_service: 'App-Services', linux_web_app: 'App-Services', windows_web_app: 'App-Services',
    app_service_environment: 'App-Service-Environments', app_service_certificate: 'App-Service-Certificates', function_app: 'Function-Apps',
    linux_function_app: 'Function-Apps', windows_function_app: 'Function-Apps', static_web_app: 'Static-Apps', static_site: 'Static-Apps',
    spring_cloud_: 'Azure-Spring-Apps', api_management: 'API-Management-Services', notification_hub: 'Notification-Hubs', signalr_: 'SignalR',
    web_pubsub: 'pubsub', app_configuration: 'App-Configuration', communication_service: 'Azure-Communication-Services', maps_: 'Azure-Maps-Accounts',
    // Network
    virtual_network: 'Virtual-Networks', subnet: 'Subnet', network_interface: 'Network-Interfaces', public_ip: 'Public-IP-Addresses', public_ip_prefix: 'Public-IP-Prefixes',
    network_security_group: 'Network-Security-Groups', network_security_rule: 'Network-Security-Groups', application_security_group: 'Application-Security-Groups',
    route: 'Route-Tables', lb: 'Load-Balancers', application_gateway: 'Application-Gateways', application_load_balancer: 'Application-Gateway-Containers',
    web_application_firewall_policy: 'Web-Application-Firewall-Policies(WAF)', firewall: 'Firewalls', firewall_policy: 'Azure-Firewall-Policy',
    ip_group: 'IP-Groups', bastion_host: 'Bastions', nat_gateway: 'NAT', private_endpoint: 'Private-Endpoints', private_link_: 'Private-Link-Service',
    virtual_network_gateway: 'Virtual-Network-Gateways', local_network_gateway: 'Local-Network-Gateways', virtual_network_gateway_connection: 'Connections',
    virtual_network_peering: 'Peerings', express_route_: 'ExpressRoute-Circuits', virtual_wan: 'Virtual-WANs', virtual_hub: 'Virtual-WAN-Hub',
    vpn_: 'Virtual-Network-Gateways', point_to_site_: 'Virtual-Network-Gateways', dns_: 'DNS-Zones', private_dns_: 'DNS-Zones', private_dns_resolver: 'DNS-Private-Resolver',
    traffic_manager_: 'Traffic-Manager-Profiles', frontdoor: 'Front-Door-and-CDN-Profiles', cdn_: 'CDN-Profiles', cdn_frontdoor_: 'Front-Door-and-CDN-Profiles',
    network_ddos_protection_plan: 'DDoS-Protection-Plans', network_watcher: 'Network-Watcher', network_manager: 'Network-Managers', network_security_perimeter: 'Network-Security-Perimeters',
    // Data
    storage_: 'Storage-Accounts', storage_share: 'Azure-Fileshares', storage_container: 'Storage-Container', storage_queue: 'Storage-Queue', storage_table: 'Table',
    storage_sync: 'Storage-Sync-Services', netapp_: 'Azure-NetApp-Files', elastic_san: 'Elastic-SAN', hpc_cache: 'Azure-HCP-Cache', data_share: 'Data-Shares',
    sql_server: 'SQL-Server', sql_: 'SQL-Database', mssql_: 'SQL-Database', mssql_server: 'SQL-Server', mssql_elasticpool: 'SQL-Elastic-Pools', sql_elasticpool: 'SQL-Elastic-Pools',
    mssql_managed_: 'SQL-Managed-Instance', sql_managed_: 'SQL-Managed-Instance', mssql_virtual_machine: 'Azure-SQL-VM',
    mysql_: 'Azure-Database-MySQL-Server', mariadb_: 'Azure-Database-MariaDB-Server', postgresql_: 'Azure-Database-PostgreSQL-Server',
    cosmosdb_: 'Azure-Cosmos-DB', mongo_cluster: 'Azure-Cosmos-DB', redis_: 'Cache-Redis', managed_redis: 'Azure-Managed-Redis', oracle_: 'Oracle-Database',
    data_factory: 'Data-Factories', databricks_: 'Azure-Databricks', synapse_: 'Azure-Synapse-Analytics', kusto_: 'Azure-Data-Explorer-Clusters',
    stream_analytics_: 'Stream-Analytics-Jobs', hdinsight_: 'HD-Insight-Clusters', analysis_services_: 'Analysis-Services', powerbi_embedded: 'Power-BI-Embedded',
    // Integration, IoT
    servicebus_: 'Azure-Service-Bus', eventhub: 'Event-Hubs', eventhub_cluster: 'Event-Hub-Clusters', eventgrid_: 'Event-Grid-Topics', eventgrid_domain: 'Event-Grid-Domains',
    eventgrid_event_subscription: 'Event-Grid-Subscriptions', eventgrid_system_topic: 'System-Topic', relay_: 'Relays', logic_app_: 'Logic-Apps',
    iothub: 'IoT-Hub', iothub_dps: 'Device-Provisioning-Services', iotcentral_: 'IoT-Central-Applications', digital_twins_: 'Digital-Twins',
    // AI
    cognitive_: 'Cognitive-Services', search_: 'Cognitive-Search', bot_: 'Bot-Services', machine_learning_: 'Machine-Learning', ai_: 'AI-Studio',
    // Identity, security
    key_vault: 'Key-Vaults', user_assigned_identity: 'Managed-Identities', federated_identity_credential: 'Managed-Identities',
    role_: 'Entra-Identity-Custom-Roles', active_directory_domain_service: 'Entra-Domain-Services', aadb2c_directory: 'Azure-AD-B2C',
    security_center_: 'Microsoft-Defender-for-Cloud', sentinel_: 'Azure-Sentinel', attestation_provider: 'AzureAttestation', dedicated_hardware_security_module: 'Dedicated-HSM',
    // Operations
    log_analytics_: 'Log-Analytics-Workspaces', application_insights: 'Application-Insights', monitor_: 'Monitor', monitor_action_group: 'Alerts',
    monitor_metric_alert: 'Alerts', monitor_scheduled_query_rules_: 'Alerts', monitor_activity_log_alert: 'Alerts', monitor_autoscale_setting: 'Auto-Scale',
    monitor_diagnostic_setting: 'Diagnostics-Settings', monitor_data_collection_: 'Data-Collection-Rules', dashboard_grafana: 'Azure-Managed-Grafana',
    portal_dashboard: 'Dashboard', recovery_services_: 'Recovery-Services-Vaults', backup_: 'Recovery-Services-Vaults', site_recovery_: 'Recovery-Services-Vaults',
    data_protection_: 'Backup-Vault', automation_: 'Automation-Accounts', resource_group: 'Resource-Groups', resource_group_template_deployment: 'Templates',
    management_group: 'Management-Groups', management_lock: 'Customer-Lockbox-for-Microsoft-Azure', policy_: 'Policy', subscription: 'Subscriptions',
    consumption_budget_: 'Cost-Budgets', chaos_studio_: 'Azure-Chaos-Studio', load_test: 'Azure-Load-Testing', purview_account: 'Azure-Data-Catalog',
    healthcare_: 'Azure-API-for-FHIR', confidential_ledger: 'Confidential-Ledgers', lighthouse_: 'Azure-Lighthouse'
};
const PREFIXES = Object.keys(ICONS).sort((a, b) => b.length - a.length);
const DIR = path.join(__dirname, '..', 'resources', 'azure-icons');

let files: Map<string, string> | undefined;
const cache = new Map<string, string>();

export function iconName(type: string): string {
    if (type === 'module') { return 'Module'; }
    const bare = type.replace(/^azurerm_/, '');
    const hit = type.startsWith('azurerm_') ? PREFIXES.find(p => bare === p || bare.startsWith(p.endsWith('_') ? p : p + '_')) : undefined;
    return hit ? ICONS[hit] : 'Resource-Explorer';
}

/** The icon's SVG. Ids are made unique, because several icons share one document. */
export function iconSvg(name: string): string {
    if (!cache.has(name)) {
        files ??= new Map(fs.readdirSync(DIR).map(f => [f.replace(/^\d+-icon-service-|\.svg$/g, ''), f]));
        const file = files.get(name);
        if (!file) { throw new Error(`No icon file for ${name}`); }
        const id = name.replace(/\W/g, '');
        cache.set(name, fs.readFileSync(path.join(DIR, file), 'utf8')
            .replace(/<\?xml[^>]*>|<!--[\s\S]*?-->|<title>[\s\S]*?<\/title>/g, '')
            .replace(/\bid="([^"]+)"/g, `id="${id}-$1"`)
            .replace(/url\(#([^)]+)\)/g, `url(#${id}-$1)`)
            .replace(/href="#([^"]+)"/g, `href="#${id}-$1"`)
            .trim());
    }
    return cache.get(name)!;
}

const WORDS: Record<string, string> = {
    aks: 'AKS', api: 'API', app: 'app', cdn: 'CDN', cosmosdb: 'Cosmos DB', ddos: 'DDoS', dns: 'DNS', eventgrid: 'Event Grid', eventhub: 'Event Hubs', frontdoor: 'Front Door',
    hdinsight: 'HDInsight', iothub: 'IoT Hub', ip: 'IP', kusto: 'Data Explorer', lb: 'Load balancer', mssql: 'SQL', mysql: 'MySQL', mariadb: 'MariaDB', nat: 'NAT', netapp: 'NetApp',
    postgresql: 'PostgreSQL', servicebus: 'Service Bus', signalr: 'SignalR', sql: 'SQL', ssh: 'SSH', vm: 'VM', vpn: 'VPN', wan: 'WAN', elasticpool: 'elastic pool',
    linux: 'Linux', windows: 'Windows', kubernetes: 'Kubernetes', redis: 'Redis', databricks: 'Databricks'
};

/** azurerm_linux_virtual_machine becomes "Linux virtual machine". */
export function typeLabel(type: string): string {
    const text = type.replace(/^azurerm_|^arm_(part_)?/, '').split('_').map(w => WORDS[w] ?? w).join(' ');
    return text.charAt(0).toUpperCase() + text.slice(1);
}
