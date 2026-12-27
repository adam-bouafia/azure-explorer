const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { load, findRoots, rootOf, valueFiles, isAzureFile } = require('../out/project.js');
const { estimate } = require('../out/pricing/estimate.js');
const { findings } = require('../out/security.js');
const { buildGraph } = require('../out/graph.js');

function folder(files) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'azx-')));
    for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), typeof text === 'string' ? text : JSON.stringify(text, null, 2));
    }
    return dir;
}
const bicep = (files, params) => load(path.join(folder(typeof files === 'string' ? { 'main.bicep': files } : files), 'main.bicep'), params);
const arm = (template, params) => load(path.join(folder({ 'azuredeploy.json': { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', ...template }, ...params }), 'azuredeploy.json'), params && Object.keys(params)[0]);
const cost = (project, usage, region) => estimate(project, { snapshotFile: path.join(__dirname, '../data/prices.json.gz'), cacheDir: folder({}), live: false, currency: 'USD' }, usage, region);
const names = p => p.resources[0].instances.map(i => i.attrs.name);
/** The value of an expression, read back from the name of a resource. */
const value = (text, before = '') => bicep(`${before}\nresource x 'Microsoft.Network/virtualNetworks@2024-05-01' = {\n name: 'n'\n tags: { v: ${text} }\n}`).resources[0].instances[0].attrs.tags.v;

for (const [text, expected] of [
    ["'a${1 + 1}b'", 'a2b'], ["'it\\'s \\${x}'", "it's ${x}"], ["'''raw ${x}'''", 'raw ${x}'], ['7 / 2', 3], ["true ? 'a' : 'b'", 'a'], ["null ?? 'x'", 'x'],
    ["'A' =~ 'a'", true], ['[\n 1\n 2\n]', [1, 2]], ["[for i in range(0, 3): 'n${i}']", ['n0', 'n1', 'n2']], ["[for (x, i) in ['a', 'b']: '${x}${i}']", ['a0', 'b1']],
    ["{ a: { b: 1 } }.a.b", 1], ["{ a: 1 }.?z ?? 'none'", 'none'], ["union({ a: 1 }, { b: 2 })", { a: 1, b: 2 }], ["{ ...{ a: 1 }, b: 2 }", { a: 1, b: 2 }], ["[...[1], 2]", [1, 2]],
    ["map([1, 2], x => x * 2)", [2, 4]], ["filter([1, 2, 3], x => x > 1)", [2, 3]], ["contains(['a'], 'a')", true], ["empty('')", true], ["format('{0}-{1}', 'a', 1)", 'a-1'],
    ["cidrSubnet('10.0.0.0/16', 24, 2)", '10.0.2.0/24'], ["toLower('AB')", 'ab'], ["substring('abcd', 1, 2)", 'bc'], ["split('a,b', ',')[1]", 'b'], ["az.length('abc')", 3], ["1 +\n 2", 3],
]) { test(`Bicep: ${text.replace(/\n/g, ' ')}`, () => assert.deepEqual(value(text), expected)); }

test('Bicep: functions, types and decorators', () => {
    assert.equal(value('twice(sizes.small)', `@description('a\\'b')\ntype size = 'a' | 'b'\n@allowed([\n 'x'\n 'y'\n])\nparam p string = 'x'\nvar sizes = {\n small: 2 // two\n}\nfunc twice(n int) int => n * 2`), 4);
});

test('zone redundancy of a managed instance and of Cosmos DB is priced in Bicep too', async () => {
    const e = await cost(bicep(`resource mi 'Microsoft.Sql/managedInstances@2023-08-01-preview' = {
  name: 'mi'
  location: 'eastus'
  sku: { name: 'GP_Gen5' }
  properties: { vCores: 4, zoneRedundant: true, storageSizeInGB: 32 }
}
resource a 'Microsoft.DocumentDB/databaseAccounts@2023-04-15' = {
  name: 'a'
  location: 'eastus'
  properties: { locations: [ { locationName: 'eastus', isZoneRedundant: true } ] }
}
resource d 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2023-04-15' = {
  parent: a
  name: 'd'
  properties: { options: { throughput: 1000 } }
}`));
    assert.ok(e.resources.get('mi').lines.some(l => l.label === 'Zone redundancy' && l.quantity === 4));
    assert.equal(e.resources.get('d').lines[0].quantity, 12.5);
});

test('a loop makes one resource per step, and a false condition none', () => {
    const p = bicep(`param on bool = false
resource a 'Microsoft.Network/virtualNetworks@2024-05-01' = [for n in ['x', 'y']: { name: 'v-\${n}' }]
resource b 'Microsoft.Network/natGateways@2024-05-01' = if (on) { name: 'b' }`);
    assert.deepEqual(names(p), ['v-x', 'v-y']);
    assert.equal(p.resources[1].instances.length, 0);
});

test('existing resources are not priced again', () => {
    assert.equal(bicep("resource a 'Microsoft.Network/natGateways@2024-05-01' existing = { name: 'a' }").resources.length, 0);
});

const LINKED = {
    'main.bicep': `targetScope = 'subscription'
param size string
resource rg 'Microsoft.Resources/resourceGroups@2024-03-01' = { name: 'rg-shop', location: 'westeurope' }
module net 'net.bicep' = { name: 'net', scope: rg, params: { prefix: 'shop' } }
module app 'app.bicep' = { name: 'app', scope: rg, params: { subnetId: net.outputs.appId, size: size } }`,
    'net.bicep': `param prefix string
param location string = resourceGroup().location
resource nsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = { name: 'nsg', location: location, properties: { securityRules: [
  { name: 'ssh', properties: { direction: 'Inbound', access: 'Allow', protocol: 'Tcp', sourceAddressPrefix: '*', destinationPortRange: '22' } }
] } }
resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = { name: '\${prefix}-vnet', location: location, properties: {
  addressSpace: { addressPrefixes: ['10.0.0.0/16'] }
  subnets: [ { name: 'app', properties: { addressPrefix: '10.0.1.0/24', networkSecurityGroup: { id: nsg.id } } } ]
} }
output appId string = vnet.properties.subnets[0].id`,
    'app.bicep': `param subnetId string
param size string
param location string = resourceGroup().location
resource cache 'Microsoft.Cache/redis@2024-03-01' = { name: 'cache', location: location, properties: { subnetId: subnetId, sku: { name: 'Standard', family: 'C', capacity: int(size) } } }`,
    'prod.bicepparam': "using './main.bicep'\nparam size = '2'",
};

test('values travel through modules, and the map places the resource in its subnet', async () => {
    const p = bicep(LINKED, 'prod.bicepparam');
    assert.deepEqual([p.problems, p.unsetVariables], [[], []]);
    const e = await cost(p), cache = e.resources.get('app.cache');
    assert.equal(cache.region, 'westeurope');
    assert.equal(cache.lines[0].meter, 'Azure Redis Cache Standard, C2 Cache');
    const g = buildGraph(p, e, findings(p), { exclude: [], showSku: true, showAddresses: true, showLines: true, showCost: true, threshold: 'low' });
    const [rg] = g.root.groups, [vnet] = rg.groups, [subnet] = vnet.groups;
    assert.deepEqual([rg.title, vnet.title, subnet.title], ['rg-shop', 'shop-vnet', 'app']);
    assert.deepEqual(subnet.nodes.map(n => n.name).sort(), ['cache', 'nsg']);
});

test('findings give their advice in the names of Bicep', () => {
    const p = bicep(LINKED, 'prod.bicepparam');
    const all = findings(p);
    assert.ok(all.some(f => f.address === 'net.nsg' && /SSH is open/.test(f.title)));
    const web = bicep(`resource s 'Microsoft.Storage/storageAccounts@2023-05-01' = { name: 's', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: { allowBlobPublicAccess: true, supportsHttpsTrafficOnly: false, minimumTlsVersion: 'TLS1_0' } }
resource w 'Microsoft.Web/sites@2023-12-01' = { name: 'w', kind: 'app,linux', properties: {} }
resource k 'Microsoft.KeyVault/vaults@2023-07-01' = { name: 'k', properties: { sku: { name: 'standard' } } }
resource a 'Microsoft.ContainerService/managedClusters@2024-05-01' = { name: 'a', properties: { enableRBAC: false } }
resource q 'Microsoft.Sql/servers@2023-08-01' = { name: 'q', properties: { administratorLoginPassword: 'x' } }`);
    const fixes = findings(web).map(f => f.fix);
    assert.ok(fixes.length > 12);
    assert.deepEqual([...all.map(f => f.fix), ...fixes].filter(f => /[a-z]_[a-z]/.test(f)), []);
});

test('the same machine costs the same in Terraform, Bicep and ARM', async () => {
    const tf = folder({ 'main.tf': `resource "azurerm_windows_virtual_machine" "m" {
  name = "m"
  location = "westeurope"
  size = "Standard_D2s_v5"
  os_disk {
    storage_account_type = "Premium_LRS"
    disk_size_gb = 128
  }
}` });
    const body = { location: 'westeurope', properties: { hardwareProfile: { vmSize: 'Standard_D2s_v5' }, storageProfile: { imageReference: { publisher: 'MicrosoftWindowsServer', offer: 'WindowsServer' }, osDisk: { diskSizeGB: 128, managedDisk: { storageAccountType: 'Premium_LRS' } } } } };
    const text = JSON.stringify({ name: 'm', ...body }).replace(/"(\w+)":/g, '$1:').replace(/"/g, "'");
    const totals = [];
    for (const p of [load(tf), bicep(`resource m 'Microsoft.Compute/virtualMachines@2024-07-01' = ${text}`), arm({ resources: [{ type: 'Microsoft.Compute/virtualMachines', name: 'm', ...body }] })]) { totals.push((await cost(p)).monthly.toFixed(2)); }
    assert.ok(Number(totals[0]) > 100);
    assert.deepEqual(totals, [totals[0], totals[0], totals[0]]);
});

test('sizes that ARM writes differently end at the right price', async () => {
    const p = bicep(`var location = 'westeurope'
resource s 'Microsoft.Sql/servers@2023-08-01' = { name: 's', location: location }
resource d1 'Microsoft.Sql/servers/databases@2023-08-01' = { parent: s, name: 'd1', location: location, sku: { name: 'Standard', tier: 'Standard', capacity: 20 } }
resource d2 'Microsoft.Sql/servers/databases@2023-08-01' = { parent: s, name: 'd2', location: location, sku: { name: 'GP_Gen5', tier: 'GeneralPurpose', family: 'Gen5', capacity: 2 } }
resource aks 'Microsoft.ContainerService/managedClusters@2024-05-01' = { name: 'aks', location: location, sku: { name: 'Base', tier: 'Standard' }, properties: { agentPoolProfiles: [
  { name: 'system', count: 2, vmSize: 'Standard_D2s_v5', mode: 'System' }, { name: 'work', count: 3, vmSize: 'Standard_D4s_v5' }
] } }
resource acr 'Microsoft.ContainerRegistry/registries@2023-07-01' = { name: 'acr', location: location, sku: { name: 'Premium' }
  resource r 'replications' = { name: 'eastus', location: 'eastus' } }`);
    const e = await cost(p), line = (id, i = 0) => e.resources.get(id).lines[i].label;
    assert.equal(line('d1'), 'Standard S1 (DTU)');
    assert.equal(line('d2'), '2 vCores, General Purpose');
    assert.match(line('aks', 1), /Nodes \(system\): 2 × D2s_v5/);
    assert.match(line('aks.work'), /Nodes \(work\): 3 × D4s_v5/);
    assert.equal(line('acr', 1), '1 geo-replica');
});

test('the region setting is used when the code leaves the region open', async () => {
    const p = bicep("param location string = resourceGroup().location\nresource n 'Microsoft.Network/publicIPAddresses@2024-05-01' = { name: 'n', location: location, sku: { name: 'Standard' } }");
    const e = await cost(p, {}, 'West Europe'), n = e.resources.get('n');
    assert.equal(n.region, 'westeurope');
    assert.match(n.notes.join(), /does not say the region: priced as westeurope/);
});

test('ARM: parameters, copies, nested templates and parameter files', async () => {
    const p = arm({
        parameters: { count: { type: 'int' }, name: { type: 'string', defaultValue: "[concat('ip-', 'x')]" } },
        variables: { copy: [{ name: 'all', count: 2, input: "[copyIndex('all')]" }] },
        resources: [
            { type: 'Microsoft.Network/publicIPAddresses', name: "[concat(parameters('name'), copyIndex(1))]", location: 'westeurope', sku: { name: 'Standard' }, copy: { name: 'ips', count: "[parameters('count')]" }, tags: { n: "[length(variables('all'))]", escaped: '[[x]' } },
            { type: 'Microsoft.Resources/deployments', name: 'inner', properties: { expressionEvaluationOptions: { scope: 'inner' }, parameters: { size: { value: "[parameters('count')]" } }, template: {
                parameters: { size: { type: 'int' } }, resources: [{ type: 'Microsoft.ContainerRegistry/registries', name: 'acr', location: 'westeurope', sku: { name: "[if(greater(parameters('size'), 2), 'Premium', 'Basic')]" } }] } } },
        ],
    }, { 'azuredeploy.parameters.json': { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#', parameters: { count: { value: 3 } } } });
    assert.deepEqual(p.problems, []);
    assert.deepEqual(p.resources.flatMap(r => r.instances.map(i => i.attrs.name)), ['ip-x1', 'ip-x2', 'ip-x3', 'acr']);
    assert.deepEqual(p.resources[0].instances[0].attrs.tags, { n: 2, escaped: '[x]' });
    assert.match((await cost(p)).resources.get('inner.registries/acr').lines[0].label, /Premium/);
    assert.ok(p.resources[3].line > p.resources[0].line);
});

test('projects are found, and each file leads to its project', () => {
    const dir = folder({
        ...Object.fromEntries(Object.entries(LINKED).map(([k, v]) => [`shop/${k}`, v])), 'shop/main.json': { $schema: 'x/deploymentTemplate.json#' },
        'arm/azuredeploy.json': { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', resources: [] }, 'package.json': {}, 'tf/main.tf': '',
    });
    const roots = findRoots(dir), at = (...f) => path.join(dir, ...f);
    assert.deepEqual(roots, [at('tf'), at('shop/main.bicep'), at('arm/azuredeploy.json')]);
    assert.equal(rootOf(at('shop/net.bicep'), roots), at('shop/main.bicep'));
    assert.equal(rootOf(at('shop/prod.bicepparam'), roots), at('shop/main.bicep'));
    assert.deepEqual(valueFiles(at('shop/main.bicep')), ['prod.bicepparam']);
    assert.deepEqual([at('package.json'), at('arm/azuredeploy.json')].map(isAzureFile), [false, true]);
});

test('a broken file is reported with its line', () => {
    const p = bicep("param a string\nresource x 'Microsoft.Network/virtualNetworks@2024-05-01' = {\n  name 'x'\n}");
    assert.match(p.problems[0].message, /Line 3: expected ":"/);
});
