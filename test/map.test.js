const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadProject } = require('../out/terraform.js');
const { buildGraph } = require('../out/graph.js');
const { layout } = require('../out/layout.js');
const { render, money, LIGHT } = require('../out/render.js');
const { iconSvg, iconName, typeLabel } = require('../out/icons.js');
const { textWidth, fit } = require('../out/font.js');
const { buildView } = require('../out/view.js');
const { estimate, formula } = require('../out/pricing/estimate.js');
const { findings } = require('../out/security.js');
const { toPng } = require('../out/png.js');

const options = { exclude: [], showSku: true, showAddresses: true, showLines: true, showCost: false, threshold: 'low' };
const example = path.join(__dirname, '..', 'example');
function project(hcl) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azx-'));
    fs.writeFileSync(path.join(dir, 'main.tf'), hcl);
    return loadProject(dir);
}
const flat = g => [g, ...g.groups.flatMap(flat)];
const boxOf = (graph, id) => flat(graph.root).find(g => g.nodes.some(n => n.id === id))?.id;

test('puts things in their subnet, network and resource group', () => {
    const graph = buildGraph(loadProject(example), undefined, [], options);
    assert.equal(boxOf(graph, 'azurerm_kubernetes_cluster.main'), 'azurerm_subnet.aks');
    assert.equal(boxOf(graph, 'azurerm_network_security_group.data'), 'azurerm_subnet.data');
    assert.equal(boxOf(graph, 'azurerm_storage_account.images'), 'azurerm_resource_group.main');
    assert.deepEqual(graph.root.groups.map(g => g.title), ['rg-shop-prod']);
    assert.equal(graph.root.groups[0].groups[0].groups.length, 3);
});
test('a role assignment is a line from who gets access to what', () => {
    const graph = buildGraph(loadProject(example), undefined, [], options);
    assert.ok(graph.edges.some(e => e.from === 'azurerm_kubernetes_cluster.main' && e.to === 'azurerm_container_registry.main'));
    assert.ok(!flat(graph.root).some(g => g.nodes.some(n => n.id.startsWith('azurerm_role_assignment'))));
});
test('a network card belongs to its machine, a secret to its vault, and a firewall exception does not place a vault in a subnet', () => {
    const graph = buildGraph(project(`
resource "azurerm_subnet" "s" { name = "s" }
resource "azurerm_network_interface" "n" {
  ip_configuration { subnet_id = azurerm_subnet.s.id }
}
resource "azurerm_linux_virtual_machine" "vm" { network_interface_ids = [azurerm_network_interface.n.id] }
resource "azurerm_key_vault" "kv" {
  network_acls { virtual_network_subnet_ids = [azurerm_subnet.s.id] }
}
resource "azurerm_key_vault_secret" "x" {
  key_vault_id = azurerm_key_vault.kv.id
  value        = "hunter2"
}`), undefined, [], options);
    const nodes = flat(graph.root).flatMap(g => g.nodes);
    assert.deepEqual(nodes.map(n => n.id).sort(), ['azurerm_key_vault.kv', 'azurerm_linux_virtual_machine.vm']);
    assert.equal(boxOf(graph, 'azurerm_linux_virtual_machine.vm'), 'azurerm_subnet.s');
    assert.equal(boxOf(graph, 'azurerm_key_vault.kv'), '');
});
test('nothing overlaps and no line runs through a node', () => {
    const l = layout(buildGraph(loadProject(example), undefined, [], options));
    const hits = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    l.nodes.forEach((a, i) => l.nodes.slice(i + 1).forEach(b => assert.ok(!hits(a, b), `${a.node.id} on ${b.node.id}`)));
    assert.ok(l.edges.length >= 5);
    for (const { edge, points } of l.edges) {
        for (let i = 1; i < points.length; i++) {
            const [[x1, y1], [x2, y2]] = [points[i - 1], points[i]];
            assert.ok(x1 === x2 || y1 === y2, 'lines are straight');
            const line = { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x1 - x2) || 1, h: Math.abs(y1 - y2) || 1 };
            for (const n of l.nodes) { if (n.node.id !== edge.from && n.node.id !== edge.to) { assert.ok(!hits(line, n), `${edge.from} to ${edge.to} crosses ${n.node.id}`); } }
        }
    }
});
test('names from the code cannot add markup to the drawing', () => {
    const p = project('resource "azurerm_storage_account" "x" { name = "<script>alert(1)</script>" }');
    const svg = render(layout(buildGraph(p, undefined, [], options)), { palette: LIGHT, title: '"><img src=x>' });
    assert.ok(!/<script|<img/.test(svg));
});
test('secret values never reach the panel', () => {
    const p = project('resource "azurerm_mssql_server" "x" {\n administrator_login_password = "hunter2"\n version = "12.0"\n}');
    const found = findings(p), graph = buildGraph(p, undefined, found, options);
    assert.ok(!JSON.stringify(buildView(p, graph, undefined, found, [], { files: [], file: '' })).includes('hunter2'));
});
test('every documented type has an icon file and a readable name', () => {
    for (const t of require('../data/taggable.json')) { assert.match(iconSvg(iconName(`azurerm_${t}`)), /^<svg/); }
    assert.equal(iconName('azurerm_mssql_managed_instance'), 'SQL-Managed-Instance');
    assert.equal(iconName('azurerm_lb_rule'), 'Load-Balancers');
    assert.equal(typeLabel('azurerm_linux_virtual_machine'), 'Linux virtual machine');
});
test('measures text with the bundled font', () => {
    assert.ok(textWidth('iii', 10) < textWidth('WWW', 10));
    const cut = fit('storage-account-production-001', 90, 13);
    assert.ok(cut.includes('…') && cut.endsWith('001') && textWidth(cut, 13) <= 90);
});
test('writes money and formulas a person can check', async () => {
    assert.equal(money(3.65, 'USD'), '$3.65');
    assert.equal(money(1852.4, 'EUR'), '€1,852');
    assert.equal(money(480.4, 'JPY'), '¥480');
    const line = { label: '', quantity: 3, unitPrice: 0.23, unit: '1 Hour', monthly: 503.7, meter: '' };
    assert.equal(formula(line, 'USD'), '3 × $0.23 per hour × 730 hours');
    assert.equal(formula({ ...line, quantity: 500, unitPrice: 0.024, unit: '1 GB/Month', usage: 'gb', monthly: 12 }, 'USD'), '500 × $0.024 per GB per month');
    assert.equal(formula({ ...line, quantity: 50000, unitPrice: 0.03, unit: '10K', usage: 'n', monthly: 0.15 }, 'USD'), '50,000 × $0.03 per 10,000');
});
test('draws a PNG without a browser', async () => {
    const p = loadProject(example);
    const cost = await estimate(p, { snapshotFile: path.join(__dirname, 'fixtures', 'prices.json.gz'), live: false, currency: 'USD' });
    const png = await toPng(render(layout(buildGraph(p, cost, [], { ...options, showCost: true })), { palette: LIGHT, title: 'example', estimate: cost }));
    assert.equal(Buffer.from(png.slice(1, 4)).toString(), 'PNG');
    assert.ok(png.length > 50000);
});

test('the panel replaces every colour it takes from VS Code when its light or dark differs from the editor', () => {
    const css = fs.readFileSync(path.join(__dirname, '../media/panel.css'), 'utf8');
    const used = new Set([...css.matchAll(/var\((--vscode-(?!font)[\w-]+)/g)].map(m => m[1]));
    const blocks = [...css.matchAll(/^\.(?:light|dark) body:is\([^{]*\{([^}]*)\}/gm)].map(m => m[1]);
    assert.equal(blocks.length, 2);
    for (const block of blocks) { assert.deepEqual([...used].filter(name => !block.includes(`${name}:`)), []); }
});

test('writes prices in the text colour: green would read as good news', async () => {
    const p = loadProject(example), cost = await estimate(p, { snapshotFile: path.join(__dirname, 'fixtures', 'prices.json.gz'), live: false, currency: 'USD' });
    const svg = render(layout(buildGraph(p, cost, [], { ...options, showCost: true })), { palette: LIGHT, title: 'Shop', estimate: cost });
    const prices = [...svg.matchAll(/fill="(#\w+)"[^>]*>\$[\d,.]+/g)].map(m => m[1]);
    assert.ok(prices.length > 3);
    assert.deepEqual([...new Set(prices)], [LIGHT.ink]);
});
