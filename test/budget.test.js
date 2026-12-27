const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadProject } = require('../out/terraform.js');
const { estimate } = require('../out/pricing/estimate.js');
const { fit } = require('../out/pricing/budget.js');
const { suggestion } = require('../out/pricing/suggestion.js');

const snapshotFile = path.join(__dirname, 'fixtures', 'prices.json.gz');
function project(hcl) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azx-'));
    fs.writeFileSync(path.join(dir, 'main.tf'), hcl);
    try { return loadProject(dir); } finally { fs.rmSync(dir, { recursive: true }); }
}
const block = (type, body, name = 'x') => `resource "azurerm_${type}" "${name}" {\n location = "East US"\n ${body}\n}\n`;
const price = hcl => estimate(project(hcl), { snapshotFile, live: false, currency: 'USD' });
async function plan(hcl, amount, keep = [], currency = 'USD') {
    const p = project(hcl);
    return fit(p, await estimate(p, { snapshotFile, live: false, currency: 'USD' }), { amount, currency, keep }, snapshotFile);
}
const sizes = p => p.changes.map(c => c.sets[0].to).sort();
const all = p => Object.assign({}, ...p.changes.flatMap(c => c.sets.map(s => ({ [s.path]: s.to }))));

const vm = (size, name) => block('linux_virtual_machine', `size = "${size}"\n os_disk {\n storage_account_type = "Premium_LRS"\n disk_size_gb = 128\n }`, name);
const db = 'sku_name = "GP_Standard_D8ds_v5"\n storage_mb = 131072\n high_availability { mode = "ZoneRedundant" }';
const SHOP = vm('Standard_D8s_v5', 'a') + vm('Standard_D8s_v5', 'b') + block('postgresql_flexible_server', db);

test('a budget with room only swaps what costs less for the same capacity', async () => {
    const p = await plan(SHOP, 100000);
    assert.ok(p.fits);
    assert.deepStrictEqual(sizes(p), ['Standard_D8as_v5', 'Standard_D8as_v5']);
    assert.ok(p.changes.every(c => c.halved === 0));
});

test('the plan costs what the changed code costs', async () => {
    const now = (await price(SHOP)).monthly;
    for (const share of [0.95, 0.8, 0.6, 0.35]) {
        const p = await plan(SHOP, now * share);
        let hcl = SHOP;
        for (const c of p.changes) {
            const [head, ...rest] = hcl.split(/(?=resource ")/);
            hcl = [head, ...rest].map(b => b.includes(`"${c.address.replace('.', '" "')}"`) ? c.sets.reduce((code, s) => code.replace(s.from, s.to), b) : b).join('');
        }
        assert.ok(Math.abs((await price(hcl)).monthly - p.after) < 0.01, `${share}: ${p.after}`);
        assert.strictEqual(p.fits, p.after <= p.budget + 0.005);
    }
});

test('no other set of sizes loses less and fits', async () => {
    // Every combination, by hand: each resource as it is, halved once, or halved twice.
    const vms = ['Standard_D8as_v5', 'Standard_D4as_v5', 'Standard_D2as_v5'], dbs = ['D8ds', 'D4ds', 'D2ds'];
    const all = [];
    for (let a = 0; a < 3; a++) { for (let b = 0; b < 3; b++) { for (let d = 0; d < 3; d++) {
        const cost = (await price(vm(vms[a], 'a') + vm(vms[b], 'b') + block('postgresql_flexible_server', db.replace('D8ds', dbs[d])))).monthly;
        all.push({ cost, loss: a * a + b * b + d * d });
    } } }
    for (const budget of all.map(x => x.cost + 0.01)) {
        const p = await plan(SHOP, budget), loss = p.changes.reduce((sum, c) => sum + c.halved ** 2, 0);
        const least = Math.min(...all.filter(x => x.cost <= budget).map(x => x.loss));
        assert.strictEqual(loss, least, `budget ${budget}`);
        assert.ok(Math.abs(p.after - Math.min(...all.filter(x => x.loss === least).map(x => x.cost))) < 0.01);
    }
});

test('things are given up only when sizes alone do not reach the budget', async () => {
    const floor = (await price(vm('Standard_D2as_v5', 'a') + vm('Standard_D2as_v5', 'b') + block('postgresql_flexible_server', db.replace('D8ds', 'D2ds')))).monthly;
    assert.deepStrictEqual((await plan(SHOP, floor + 0.01)).changes.flatMap(c => c.risks), []);
    const lower = await plan(SHOP, floor - 1);
    assert.ok(lower.fits && lower.after <= floor - 1);
    assert.ok(lower.changes.some(c => c.risks.length));
});

test('what cannot fit says so, with the cheapest there is and what is left', async () => {
    const p = await plan(SHOP + block('firewall', 'sku_name = "AZFW_VNet"\n sku_tier = "Premium"'), 10);
    assert.strictEqual(p.fits, false);
    assert.strictEqual(p.left[0].address, 'azurerm_firewall.x');
    assert.ok(Math.abs(p.left.reduce((sum, x) => sum + x.monthly, 0) - p.after) < 0.01);
});

// A small API with a database that is far too big for it: the plan has to leave the vCore model.
const API = block('mssql_database', 'sku_name = "GP_Gen5_2"\n max_size_gb = 32') + block('container_app', `template {
 min_replicas = 1
 container {
 name = "api"
 cpu = 2
 memory = "4Gi"
 }
 }
 ingress { target_port = 8000 }`);
test('a small API fits in 50 dollars', async () => {
    const p = await plan(API, 50);
    assert.ok(p.fits);
    assert.deepStrictEqual(all(p), { sku_name: 'S1', max_size_gb: 250, 'template.container.cpu': 0.5, 'template.container.memory': '1Gi' });
    const code = API.replace('GP_Gen5_2', 'S1').replace('cpu = 2', 'cpu = 0.5').replace('4Gi', '1Gi').replace('= 32', '= 250');
    assert.ok(Math.abs((await price(code)).monthly - p.after) < 0.01);
});
test('stopping an app comes last', async () => {
    assert.ok(!('template.min_replicas' in all(await plan(API, 30))));
    const p = await plan(API, 16);
    assert.ok(p.fits && all(p)['template.min_replicas'] === 0 && p.changes.some(c => /billed on top/.test(c.risks.join())));
});
test('a plan has the date of its prices, also without a suggestion', async () => {
    const p = await plan(block('firewall', 'sku_name = "AZFW_VNet"\n sku_tier = "Premium"'), 50);
    assert.deepStrictEqual([p.changes, p.asOf], [[], '2026-12-25']);
});

test('a resource the user keeps is left alone', async () => {
    const p = await plan(SHOP, 1, ['azurerm_postgresql_flexible_server.x']);
    assert.ok(p.changes.length === 2 && p.changes.every(c => !c.address.includes('postgresql')));
});

test('a budget follows the currency', async () => {
    const e = await estimate(project(SHOP), { snapshotFile, live: false, currency: 'USD' });
    const euro = await estimate(project(SHOP), { snapshotFile, live: false, currency: 'EUR' });
    assert.strictEqual((await plan(SHOP, 1000, [], 'EUR')).budget, Math.round(1000 * e.monthly / euro.monthly));
});

const LOWEST = [
    ['old D sizes, whose number is not the vCPU count', 'linux_virtual_machine', 'size = "Standard_D3_v2"\n os_disk { storage_account_type = "Standard_LRS" }', {}],
    ['a size with no smaller one', 'linux_virtual_machine', 'size = "Standard_B2ms"\n os_disk { storage_account_type = "Standard_LRS" }', {}],
    ['nodes', 'kubernetes_cluster', 'sku_tier = "Standard"\n default_node_pool {\n name = "sys"\n vm_size = "Standard_D4s_v5"\n node_count = 3\n }', { 'default_node_pool.vm_size': 'Standard_D2as_v5', 'default_node_pool.node_count': 1, sku_tier: 'Free' }],
    ['nodes that scale by themselves', 'kubernetes_cluster', 'default_node_pool {\n name = "sys"\n vm_size = "Standard_D2as_v5"\n auto_scaling_enabled = true\n node_count = 3\n min_count = 3\n max_count = 5\n }', {}],
    ['an old plan', 'service_plan', 'os_type = "Linux"\n sku_name = "S2"', { sku_name: 'B1' }],
    ['a plan spread over zones', 'service_plan', 'os_type = "Linux"\n sku_name = "P1v3"\n zone_balancing_enabled = true', { sku_name: 'P0v3' }],
    ['burstable database', 'postgresql_flexible_server', 'sku_name = "B_Standard_B2ms"', { sku_name: 'B_Standard_B1ms' }],
    ['a database with a standby', 'postgresql_flexible_server', 'sku_name = "GP_Standard_D2ds_v5"\n high_availability { mode = "ZoneRedundant" }', { sku_name: 'B_Standard_B1ms', high_availability: undefined }],
    ['SQL S4 with more data than S2 holds', 'mssql_database', 'sku_name = "S4"\n max_size_gb = 500', { sku_name: 'S3' }],
    ['SQL S4 with a size only Azure knows', 'mssql_database', 'sku_name = "S4"\n max_size_gb = var.gb', {}],
    ['SQL vCores that hold too much', 'mssql_database', 'sku_name = "GP_Gen5_8"\n max_size_gb = 1500', {}],
    ['SQL vCores too full for DTU', 'mssql_database', 'sku_name = "GP_Gen5_4"\n max_size_gb = 500', { sku_name: 'GP_Gen5_2' }],
    ['SQL over several zones', 'mssql_database', 'sku_name = "GP_Gen5_4"\n zone_redundant = true', { sku_name: 'GP_Gen5_2' }],
    ['Redis stops at 1', 'redis_cache', 'sku_name = "Standard"\n family = "C"\n capacity = 2', { capacity: 1, sku_name: 'Basic' }],
    ['a disk keeps its space', 'managed_disk', 'storage_account_type = "Premium_LRS"\n disk_size_gb = 256', { storage_account_type: 'StandardSSD_LRS' }],
    ['a firewall is protection', 'firewall', 'sku_name = "AZFW_VNet"\n sku_tier = "Premium"', {}],
    ['the web firewall stays, its copies may go', 'application_gateway', 'sku {\n name = "WAF_v2"\n tier = "WAF_v2"\n capacity = 2\n }', { 'sku.capacity': 1 }],
    ['a private registry', 'container_registry', 'sku = "Premium"\n public_network_access_enabled = false', {}],
    ['a registry', 'container_registry', 'sku = "Premium"', { sku: 'Basic' }],
    ['two containers in one app', 'container_group', 'container {\n cpu = 2\n memory = 4\n }\n container {\n cpu = 1\n memory = 2\n }', {}],
];
for (const [name, type, body, expected] of LOWEST) {
    test(`cheapest for: ${name}`, async () => assert.deepStrictEqual(all(await plan(`variable "gb" {}\n${block(type, body)}`, 0.01)), expected));
}

test('for_each with different sizes is left alone, with one size it is one change', async () => {
    const each = map => `resource "azurerm_linux_virtual_machine" "x" {\n for_each = ${map}\n location = "East US"\n size = each.value\n os_disk { storage_account_type = "Standard_LRS" }\n}`;
    assert.deepStrictEqual(sizes(await plan(each('{ a = "Standard_D4s_v5", b = "Standard_D8s_v5" }'), 1)), []);
    assert.deepStrictEqual(sizes(await plan(each('{ a = "Standard_D4s_v5", b = "Standard_D4s_v5" }'), 200)), ['Standard_D2as_v5']);
});

test('a plan makes no request, also when live prices are on', async () => {
    const p = project(SHOP), before = globalThis.fetch;
    const now = await estimate(p, { snapshotFile, live: false, currency: 'USD' });
    let calls = 0;
    globalThis.fetch = async () => { calls++; throw new Error('no network'); };
    try { await fit(p, now, { amount: 500, currency: 'EUR', keep: [] }, snapshotFile); } finally { globalThis.fetch = before; }
    assert.strictEqual(calls, 0);
});

async function code(hcl, amount) {
    const p = project(hcl), e = await estimate(p, { snapshotFile, live: false, currency: 'USD' });
    return suggestion(p, e, await fit(p, e, { amount, currency: 'USD', keep: [] }, snapshotFile));
}
const SMALL = block('mssql_database', 'sku_name = "GP_Gen5_2"\n max_size_gb = 32\n license_type = "LicenseIncluded"') +
    block('log_analytics_workspace', 'sku = "PerGB2018"\n retention_in_days = 30');

test('the suggestion is written as code, with what stays the same as well', async () => {
    const lines = (await code(SMALL, 50)).map(l => l.text);
    assert.match(lines[0], /^# main\.tf:1, \$[\d.]+ per month, was \$[\d.]+$/);
    assert.deepStrictEqual(lines.slice(1), [
        'resource "azurerm_mssql_database" "x" {', '  sku_name    = "S1" # was "GP_Gen5_2"', '  max_size_gb = 250  # was 32', '  # Take license_type out', '}', '',
        '# main.tf:7, billed by use, not in the total',
        'resource "azurerm_log_analytics_workspace" "x" {', '  sku               = "PerGB2018"', '  retention_in_days = 30', '}',
    ]);
});

test('the suggested code costs what the plan says', async () => {
    for (const [hcl, amount] of [[SHOP, 900], [SMALL, 50], [block('kubernetes_cluster', 'sku_tier = "Standard"\n default_node_pool {\n vm_size = "Standard_D4s_v5"\n node_count = 3\n }'), 200]]) {
        const lines = await code(hcl, amount);
        const back = await price(lines.map(l => l.text.replace(/^(resource .*\{)$/, '$1\n location = "East US"')).join('\n'));
        const p = await plan(hcl, amount);
        assert.ok(Math.abs(back.monthly - p.after) < 0.01, `${back.monthly} is not ${p.after}`);
        assert.ok(p.changes.length);
    }
});

test('secrets and names stay out of the suggested code', async () => {
    const lines = await code(block('container_app', 'secret {\n name = "db"\n value = "hunter2"\n }\n tags = { sku = "hunter2" }\n template {\n min_replicas = 1\n container {\n name = "hunter2"\n cpu = 2\n memory = "4Gi"\n env {\n name = "PASSWORD"\n value = "hunter2"\n }\n }\n }'), 20);
    assert.ok(lines.some(l => /cpu/.test(l.text) && l.kind === 'new'));
    assert.doesNotMatch(lines.map(l => l.text).join('\n'), /hunter2|PASSWORD/);
});

test('copies in different sizes are not written as one size', async () => {
    const text = (await code(block('linux_virtual_machine', 'for_each = { a = "Standard_D2s_v5", b = "Standard_D8s_v5" }\n size = each.value\n os_disk {\n storage_account_type = "Standard_LRS"\n }'), 50)).map(l => l.text).join('\n');
    assert.match(text, /2 copies/);
    assert.match(text, /differs per copy/);
    assert.doesNotMatch(text, /size *=/);
});
