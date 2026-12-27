// Every amount below is worked out by hand from the price list of 25 December 2026 (East US, US dollars).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadProject } = require('../out/terraform.js');
const { estimate, monthlyUnits } = require('../out/pricing/estimate.js');
const { PriceBook } = require('../out/pricing/priceBook.js');

const H = 730;
const DAY = 730 / 24;
const snapshotFile = path.join(__dirname, 'fixtures', 'prices.json.gz');

function project(hcl) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azx-'));
    fs.writeFileSync(path.join(dir, 'main.tf'), hcl);
    try { return loadProject(dir); } finally { fs.rmSync(dir, { recursive: true }); }
}
const run = (hcl, options = {}, usage) => estimate(project(hcl), { snapshotFile, live: false, currency: 'USD', ...options }, usage);
const block = (type, body) => `resource "azurerm_${type}" "x" {\n location = "East US"\n ${body}\n}\n`;

const PRICED = [
    ['VM with a disk', 'linux_virtual_machine', 'size = "Standard_D4s_v5"\n os_disk {\n storage_account_type = "Premium_LRS"\n disk_size_gb = 128\n }', 0.192 * H + 19.71],
    ['size in another case', 'linux_virtual_machine', 'size = "standard_d4s_V5"\n os_disk {\n storage_account_type = "Premium_LRS"\n disk_size_gb = 128\n }', 0.192 * H + 19.71],
    ['Windows VM', 'windows_virtual_machine', 'size = "Standard_D2s_v3"\n os_disk { storage_account_type = "StandardSSD_LRS" }', 0.188 * H + 9.6],
    ['Windows VM with own licence', 'windows_virtual_machine', 'size = "Standard_D2s_v3"\n license_type = "Windows_Server"\n os_disk { storage_account_type = "StandardSSD_LRS" }', 0.096 * H + 9.6],
    ['Spot VM', 'linux_virtual_machine', 'size = "Standard_D2s_v3"\n priority = "Spot"\n os_disk { storage_account_type = "Standard_LRS" }', 0.019277 * H + 1.536],
    ['scale set', 'linux_virtual_machine_scale_set', 'sku = "Standard_F2"\n instances = 3\n os_disk { storage_account_type = "Standard_LRS" }', 3 * (0.099 * H + 1.536)],
    ['managed disk rounds up to the next size', 'managed_disk', 'storage_account_type = "Premium_ZRS"\n disk_size_gb = 200', 57.018],
    ['Premium SSD v2 with extra IOPS', 'managed_disk', 'storage_account_type = "PremiumV2_LRS"\n disk_size_gb = 100\n disk_iops_read_write = 5000', H * (100 * 0.00011 + 2000 * 0.000007)],
    ['AKS', 'kubernetes_cluster', 'sku_tier = "Standard"\n default_node_pool {\n name = "sys"\n vm_size = "Standard_D4s_v5"\n node_count = 3\n }', H * (0.1 + 3 * 0.192 + 0.025 + 0.005) + 3 * 19.71],
    ['AKS free tier, NAT gateway, ephemeral disks', 'kubernetes_cluster', 'default_node_pool {\n name = "sys"\n vm_size = "Standard_D4s_v5"\n min_count = 2\n max_count = 5\n auto_scaling_enabled = true\n os_disk_type = "Ephemeral"\n }\n network_profile { outbound_type = "userAssignedNATGateway" }', 2 * 0.192 * H],
    ['node pool', 'kubernetes_cluster_node_pool', 'vm_size = "Standard_D2s_v5"\n node_count = 2\n os_disk_size_gb = 64', 2 * (0.096 * H + 10.207)],
    ['Linux plan', 'service_plan', 'os_type = "Linux"\n sku_name = "P1v3"\n worker_count = 3', 3 * 0.155 * H],
    ['Windows plan', 'service_plan', 'os_type = "Windows"\n sku_name = "S1"', 0.1 * H],
    ['P0v3 has no space in its name', 'service_plan', 'os_type = "Linux"\n sku_name = "P0v3"', 0.0775 * H],
    ['P1v4', 'service_plan', 'os_type = "Linux"\n sku_name = "P1v4"', 0.146 * H],
    ['Isolated v2', 'service_plan', 'os_type = "Linux"\n sku_name = "I1v2"', 0.386 * H],
    ['shared plan', 'service_plan', 'os_type = "Windows"\n sku_name = "D1"', 0.013 * H],
    ['old style plan', 'app_service_plan', 'kind = "Linux"\n reserved = true\n sku {\n tier = "Standard"\n size = "S1"\n capacity = 2\n }', 2 * 0.095 * H],
    ['elastic premium', 'service_plan', 'os_type = "Linux"\n sku_name = "EP2"', H * (2 * 0.173 + 7 * 0.0123)],
    ['container instance', 'container_group', 'container {\n name = "a"\n cpu = "0.5"\n memory = "1.5"\n }', H * (0.5 * 0.0405 + 1.5 * 0.00445)],
    ['registry with replicas', 'container_registry', 'sku = "Premium"\n georeplications { location = "westus" }\n georeplications { location = "northeurope" }', 3 * 1.6666 * DAY],
    ['public IP', 'public_ip', 'allocation_method = "Static"', 0.005 * H],
    ['public IP prefix', 'public_ip_prefix', 'prefix_length = 30', 4 * 0.006 * H],
    ['application gateway', 'application_gateway', 'sku {\n name = "WAF_v2"\n tier = "WAF_v2"\n capacity = 2\n }', H * (0.36 + 20 * 0.0144)],
    ['application gateway v1', 'application_gateway', 'sku {\n name = "Standard_Medium"\n tier = "Standard"\n capacity = 2\n }', H * 2 * 0.07],
    ['firewall', 'firewall', 'sku_name = "AZFW_VNet"\n sku_tier = "Premium"', 1.75 * H],
    ['hub firewall', 'firewall', 'sku_name = "AZFW_Hub"\n sku_tier = "Standard"', 1.25 * H],
    ['bastion', 'bastion_host', 'sku = "Standard"\n scale_units = 4', H * (0.29 + 2 * 0.14)],
    ['VPN gateway', 'virtual_network_gateway', 'type = "Vpn"\n sku = "VpnGw2AZ"', 0.54 * H],
    ['basic VPN gateway', 'virtual_network_gateway', 'type = "Vpn"\n sku = "Basic"', 0.036 * H],
    ['ExpressRoute gateway', 'virtual_network_gateway', 'type = "ExpressRoute"\n sku = "ErGw1AZ"', 0.361 * H],
    ['old ExpressRoute gateway', 'virtual_network_gateway', 'type = "ExpressRoute"\n sku = "HighPerformance"', 0.49 * H],
    ['NAT gateway', 'nat_gateway', '', 0.045 * H],
    ['private endpoint', 'private_endpoint', '', 0.01 * H],
    ['virtual hub', 'virtual_hub', '', 0.25 * H],
    ['DDoS plan', 'network_ddos_protection_plan', '', 4.032258 * H],
    ['private DNS zone', 'private_dns_zone', '', 0.5],
    ['DNS zone', 'dns_zone', '', 0.5],
    ['Front Door', 'cdn_frontdoor_profile', 'sku_name = "Premium_AzureFrontDoor"', 330],
    ['SQL S1', 'mssql_database', 'sku_name = "S1"', 0.9677 * DAY],
    ['SQL Basic', 'mssql_database', 'sku_name = "Basic"', 0.161 * DAY],
    ['SQL S4', 'mssql_database', 'sku_name = "S4"', 9.678 * DAY],
    ['SQL General Purpose', 'mssql_database', 'sku_name = "GP_Gen5_4"\n max_size_gb = 100', 4 * H * (0.152217 + 0.099966) + 100 * 0.115],
    ['SQL zone redundant with own licence', 'mssql_database', 'sku_name = "GP_Gen5_2"\n max_size_gb = 50\n zone_redundant = true\n license_type = "BasePrice"', 2 * H * (0.152217 + 0.09133) + 50 * 0.23],
    ['SQL Business Critical', 'mssql_database', 'sku_name = "BC_Gen5_4"\n max_size_gb = 100', 4 * H * (0.304435 + 0.375) + 100 * 0.25],
    ['SQL Hyperscale with a replica', 'mssql_database', 'sku_name = "HS_Gen5_2"\n read_replica_count = 1', 2 * 2 * H * 0.18266],
    ['SQL elastic pool, eDTU', 'mssql_elasticpool', 'sku {\n name = "StandardPool"\n tier = "Standard"\n capacity = 100\n }', 100 * 0.0725 * DAY],
    ['SQL elastic pool, vCore', 'mssql_elasticpool', 'max_size_gb = 64\n sku {\n name = "GP_Gen5"\n tier = "GeneralPurpose"\n family = "Gen5"\n capacity = 4\n }', 4 * H * (0.152217 + 0.099966) + 64 * 0.115],
    ['SQL managed instance', 'mssql_managed_instance', 'sku_name = "GP_Gen5"\n vcores = 8\n storage_size_in_gb = 256', 8 * H * (0.152218 + 0.099966) + 224 * 0.115],
    ['SQL S3 with exactly the included space', 'mssql_database', 'sku_name = "S3"\n max_size_gb = 250', 4.8387 * DAY],
    ['SQL S3 with space above the included 250 GB', 'mssql_database', 'sku_name = "S3"\n max_size_gb = 1024', 4.8387 * DAY + 774 * 0.17],
    ['SQL P1 with space above the included 500 GB', 'mssql_database', 'sku_name = "P1"\n max_size_gb = 1024', 15 * DAY + 524 * 0.34],
    ['SQL P11 includes 4 TB', 'mssql_database', 'sku_name = "P11"\n max_size_gb = 4096', 225.81 * DAY],
    ['SQL Standard pool with extra space', 'mssql_elasticpool', 'max_size_gb = 500\n sku {\n name = "StandardPool"\n tier = "Standard"\n capacity = 100\n }', 100 * 0.0725 * DAY + 400 * 0.17],
    ['SQL Premium pool with extra space', 'mssql_elasticpool', 'max_size_gb = 1024\n sku {\n name = "PremiumPool"\n tier = "Premium"\n capacity = 125\n }', 125 * 0.18 * DAY + 774 * 0.34],
    ['SQL managed instance across zones', 'mssql_managed_instance', 'sku_name = "GP_Gen5"\n vcores = 8\n storage_size_in_gb = 256\n zone_redundant_enabled = true', 8 * H * (0.152218 + 0.099966 + 0.091331) + 224 * 0.23],
    ['PostgreSQL', 'postgresql_flexible_server', 'sku_name = "GP_Standard_D4ds_v5"\n storage_mb = 131072', 4 * H * 0.089 + 128 * 0.115],
    ['PostgreSQL high availability', 'postgresql_flexible_server', 'sku_name = "GP_Standard_D2s_v3"\n storage_mb = 65536\n high_availability { mode = "ZoneRedundant" }', 2 * (2 * H * 0.0855 + 64 * 0.115)],
    ['PostgreSQL burstable', 'postgresql_flexible_server', 'sku_name = "B_Standard_B2ms"', 0.136 * H + 32 * 0.115],
    ['PostgreSQL Dsv5, listed under a shortened name', 'postgresql_flexible_server', 'sku_name = "GP_Standard_D2s_v5"', 2 * 0.089 * H + 32 * 0.115],
    ['MySQL burstable', 'mysql_flexible_server', 'sku_name = "B_Standard_B1ms"', 0.017 * H + 20 * 0.115],
    ['MySQL v4', 'mysql_flexible_server', 'sku_name = "GP_Standard_D2ds_v4"\n storage { size_gb = 100 }', 2 * 0.0855 * H + 100 * 0.115],
    ['MySQL Edsv5, sold per size', 'mysql_flexible_server', 'sku_name = "MO_Standard_E4ds_v5"', 0.472 * H + 20 * 0.115],
    ['Redis standard', 'redis_cache', 'sku_name = "Standard"\n family = "C"\n capacity = 1', 0.138 * H],
    ['Redis premium cluster', 'redis_cache', 'sku_name = "Premium"\n family = "P"\n capacity = 1\n shard_count = 3\n replicas_per_master = 2', 3 * H * (0.555 + 0.277)],
    ['Service Bus premium', 'servicebus_namespace', 'sku = "Premium"\n capacity = 2', 2 * 0.9275 * H],
    ['Service Bus standard', 'servicebus_namespace', 'sku = "Standard"', 0.013441 * H],
    ['Event Hubs', 'eventhub_namespace', 'sku = "Standard"\n capacity = 4', 4 * 0.03 * H],
    ['API Management', 'api_management', 'sku_name = "Developer_1"', 0.0658 * H],
    ['API Management v2', 'api_management', 'sku_name = "StandardV2_3"', H * (0.9589 + 2 * 0.68493)],
    ['AI Search', 'search_service', 'sku = "standard"\n replica_count = 3\n partition_count = 2', 6 * 0.336 * H],
    ['SignalR', 'signalr_service', 'sku {\n name = "Standard_S1"\n capacity = 2\n }', 2 * 1.61 * DAY],
    ['managed HSM', 'key_vault_managed_hardware_security_module', '', 3.2 * H],
    ['protected VM', 'backup_protected_vm', '', 10],
    ['always-on container app', 'container_app', 'template {\n min_replicas = 2\n container {\n name = "a"\n cpu = 0.5\n memory = "1Gi"\n }\n }', 2 * H * 3600 * (0.5 * 0.000003 + 1 * 0.000003)],
    ['dedicated container apps', 'container_app_environment', 'workload_profile {\n name = "d"\n workload_profile_type = "D4"\n minimum_count = 2\n maximum_count = 3\n }', H * (0.1 + 8 * 0.057077 + 32 * 0.004978)],
];

for (const [name, type, body, expected] of PRICED) {
    test(`prices ${name}`, async () => {
        const e = await run(block(type, body));
        const cost = [...e.resources.values()][0];
        assert.equal(cost.status, 'priced', cost.reason);
        assert.ok(Math.abs(e.monthly - expected) < 0.005, `${e.monthly} instead of ${expected}: ${JSON.stringify(cost.lines, null, 1)}`);
    });
}

test('counts every instance of count and for_each', async () => {
    const e = await run(`
        variable "nodes" { default = 4 }
        locals { zones = { a = 1, b = 2 } }
        resource "azurerm_public_ip" "a" { count = var.nodes, location = "eastus" }`.replace(', location', '\n location') + `
        resource "azurerm_public_ip" "b" {
          for_each = local.zones
          location = "eastus"
        }`);
    assert.ok(Math.abs(e.monthly - 6 * 0.005 * H) < 0.005);
});

test('refuses an unknown size instead of guessing one', async () => {
    const e = await run(block('linux_virtual_machine', 'size = "Standard_Nope"\n os_disk { storage_account_type = "Premium_LRS" }'));
    const cost = [...e.resources.values()][0];
    assert.equal(cost.status, 'unpriced');
    assert.match(cost.reason, /Nope/);
});

for (const [name, type, body, reason] of [
    ['container app', 'container_app', 'template {\n min_replicas = 1\n container {\n cpu = var.x\n memory = "1Gi"\n }\n }', /cpu is var\.x/],
    ['data disk', 'linux_virtual_machine_scale_set', 'sku = "Standard_D2s_v5"\n instances = 1\n os_disk { storage_account_type = "Premium_LRS" }\n data_disk {\n storage_account_type = "Premium_LRS"\n disk_size_gb = var.x\n }', /disk_size_gb is var\.x/],
]) {
    test(`refuses a ${name} whose size has no value yet`, async () => {
        const cost = [...(await run('variable "x" {}\n' + block(type, body))).resources.values()][0];
        assert.equal(cost.status, 'unpriced');
        assert.match(cost.reason, reason);
    });
}

test('Cosmos DB costs a quarter more in regions spread over zones, except with autoscale or several write regions', async () => {
    const cosmos = (account, throughput) => run(`
        resource "azurerm_cosmosdb_account" "a" {
          location = "eastus"
          ${account}
          geo_location {
            location       = "eastus"
            zone_redundant = true
          }
          geo_location { location = "westus" }
        }
        resource "azurerm_cosmosdb_sql_container" "c" {
          account_name = azurerm_cosmosdb_account.a.name
          ${throughput}
        }`).then(e => e.monthly);
    const close = (got, want) => assert.ok(Math.abs(got - want) < 0.005, `${got} instead of ${want}`);
    close(await cosmos('', 'throughput = 1000'), 10 * (1.25 + 1) * 0.008 * H);
    close(await cosmos('multiple_write_locations_enabled = true', 'throughput = 1000'), 10 * 2 * 0.016 * H);
    close(await cosmos('', 'autoscale_settings { max_throughput = 10000 }'), 10 * 2 * 0.012 * H);
});

test('says which variable is missing', async () => {
    const e = await run('variable "size" {}\n' + block('linux_virtual_machine', 'size = var.size\n os_disk { storage_account_type = "Premium_LRS" }'));
    assert.match([...e.resources.values()][0].reason, /size is var\.size/);
});

test('does not charge an app on top of its plan', async () => {
    const e = await run(block('service_plan', 'os_type = "Linux"\n sku_name = "B1"') + block('linux_web_app', 'service_plan_id = azurerm_service_plan.x.id'));
    assert.ok(Math.abs(e.monthly - 0.017 * H) < 0.005);
    assert.equal(e.resources.get('azurerm_linux_web_app.x').status, 'included');
});

test('load balancer pays per rule above five', async () => {
    const e = await run(block('lb', '') + `resource "azurerm_lb_rule" "r" {\n count = 7\n loadbalancer_id = azurerm_lb.x.id\n}`);
    assert.ok(Math.abs(e.monthly - H * (0.025 + 2 * 0.01)) < 0.005);
});

test('cosmos throughput is paid per region', async () => {
    const e = await run(`resource "azurerm_cosmosdb_account" "a" {
          location = "eastus"
          geo_location { location = "eastus" }
          geo_location { location = "westus" }
        }
        resource "azurerm_cosmosdb_sql_database" "d" {
          account_name = azurerm_cosmosdb_account.a.name
        }
        resource "azurerm_cosmosdb_sql_container" "c" {
          account_name  = azurerm_cosmosdb_account.a.name
          database_name = azurerm_cosmosdb_sql_database.d.name
          throughput    = 1000
        }`);
    assert.ok(Math.abs(e.monthly - 2 * 10 * 0.008 * H) < 0.005);
});

test('usage counts only when given, with volume tiers', async () => {
    const law = block('log_analytics_workspace', 'sku = "PerGB2018"');
    const without = await run(law);
    assert.equal(without.monthly, 0);
    assert.equal(without.resources.get('azurerm_log_analytics_workspace.x').status, 'usage');
    assert.equal(without.resources.get('azurerm_log_analytics_workspace.x').lines[0].unitPrice, 2.3);
    const withUsage = await run(law, {}, { azurerm_log_analytics_workspace: { ingested_gb: 105 } });
    assert.ok(Math.abs(withUsage.monthly - 100 * 2.3) < 0.005, 'the first 5 GB are free');
});

test('converts units of measure', () => {
    assert.equal(monthlyUnits('1 Hour', 2, true), 1460);
    assert.equal(monthlyUnits('1/Day', 1, true), 730 / 24);
    assert.equal(monthlyUnits('1/Month', 3, true), 3);
    assert.equal(monthlyUnits('1 Second', 1, true), 730 * 3600);
    assert.equal(monthlyUnits('10K', 50000, false), 5);
    assert.equal(monthlyUnits('1 GB Second', 500, false), 500);
});

test('converts to another currency at the rate in the price list', async () => {
    const hcl = block('nat_gateway', '');
    const [usd, eur] = [await run(hcl), await run(hcl, { currency: 'EUR' })];
    assert.equal(eur.currency, 'EUR');
    assert.ok(Math.abs(eur.monthly / usd.monthly - 0.911535) < 1e-6);
});

test('falls back to the bundled prices when the API is down, and says so', async () => {
    const e = await run(block('nat_gateway', ''), { live: true, fetch: async () => { throw new Error('offline'); } });
    assert.match(e.warning, /offline/);
    assert.ok(Math.abs(e.monthly - 0.045 * H) < 0.005);
});

test('asks the API once, follows pages, and reuses the disk cache for a week', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'azx-cache-'));
    let calls = 0;
    const item = { productName: 'NAT Gateway', skuName: 'Standard', meterName: 'Standard Gateway', armSkuName: '', unitOfMeasure: '1 Hour', retailPrice: 1, tierMinimumUnits: 0 };
    const fetch = async url => { calls++; return { ok: true, status: 200, json: async () => url.includes('page=2') ? { Items: [item] } : { Items: [], NextPageLink: 'https://prices.azure.com/x?page=2' } }; };
    let time = Date.UTC(2026, 11, 25);
    const book = () => new PriceBook({ snapshotFile, cacheDir, live: true, currency: 'USD', fetch, now: () => time });
    const query = { service: 'NAT Gateway', region: 'Global' };
    const first = book();
    const [a, b] = await Promise.all([first.rows(query), first.rows(query)]);
    first.save();
    assert.equal(a.length, 1);
    assert.equal(a, b);
    assert.equal(calls, 2);
    await book().rows(query);
    assert.equal(calls, 2, 'read from disk');
    time += 8 * 24 * 3600 * 1000;
    await book().rows(query);
    assert.equal(calls, 4, 'refreshed after a week');
    fs.rmSync(cacheDir, { recursive: true });
});
