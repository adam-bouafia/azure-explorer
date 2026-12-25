const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadProject } = require('../out/terraform.js');
const { findRoots } = require('../out/project.js');
const { parseHcl, evaluate, Unknown } = require('../out/hcl.js');

function folder(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azx-'));
    for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), text);
    }
    return dir;
}
const load = (files, varFile) => loadProject(folder(typeof files === 'string' ? { 'main.tf': files } : files), varFile);
const value = (text, scope = () => undefined) => evaluate(parseHcl(`x = ${text}`).attrs.x, scope);
const first = p => p.resources[0].instances[0].attrs;

for (const [text, expected] of [
    ['1 + 2 * 3', 7], ['(1 + 2) * 3', 9], ['true ? "a" : "b"', 'a'], ['!false && 1 < 2', true], ['-3', -3],
    ['"a#b // c"', 'a#b // c'], ['"say \\"hi\\""', 'say "hi"'], ['"$${raw}"', '${raw}'], ['"n-${1 + 1}"', 'n-2'],
    ['upper("a")', 'A'], ['join("-", ["a", "b"])', 'a-b'], ['format("%s-%02d", "vm", 3)', 'vm-03'],
    ['merge({ a = 1 }, { b = 2 }).b', 2], ['lookup({ a = 1 }, "z", 9)', 9], ['length([1, 2, 3])', 3],
    ['[for s in ["a", "b"] : upper(s)]', ['A', 'B']], ['{ for k, v in { a = 1, b = 2 } : k => v * 2 if v > 1 }', { b: 4 }],
    ['cidrsubnet("10.0.0.0/16", 8, 2)', '10.0.2.0/24'], ['cidrhost("10.0.1.0/24", 5)', '10.0.1.5'], ['try({}.missing, "x")', 'x'],
    ['coalesce(null, "", "c")', 'c'], ['[\n 1,\n 2, # two\n]', [1, 2]], ['concat([1], [2]...)', [1, 2]], ['[{ n = 1 }, { n = 2 }][*].n', [1, 2]],
    ['(\n true\n && false\n)', false], ['null', null],
]) {
    test(`evaluates ${text.replace(/\n/g, ' ')}`, () => assert.deepEqual(value(text), expected));
}

test('keeps the source text of what is not known', () => {
    const v = value('"${azurerm_x.y.id}/z"');
    assert.ok(v instanceof Unknown);
    assert.equal(v.source, '${azurerm_x.y.id}/z');
});

test('nested blocks do not overwrite the attributes of the resource', () => {
    const a = first(load(`resource "azurerm_linux_virtual_machine" "a" {
        name = "vm"
        size = "Standard_B2s"
        source_image_reference { 
          sku = "22_04-lts" 
        }
        os_disk { name = "disk" }
        network_interface_ids = [
          "one",
          "two",
        ]
    }`));
    assert.equal(a.name, 'vm');
    assert.equal(a.sku, undefined);
    assert.equal(a.os_disk.name, 'disk');
    assert.deepEqual(a.network_interface_ids, ['one', 'two']);
});

test('reads variables from defaults, terraform.tfvars, auto.tfvars and a chosen file, in that order', () => {
    const files = {
        'main.tf': 'variable "a" { default = "default" }\nvariable "b" { default = "default" }\nvariable "c" {}\nvariable "d" {}\nresource "azurerm_x" "x" {\n a = var.a\n b = var.b\n c = var.c\n d = var.d\n}',
        'terraform.tfvars': 'b = "tfvars"\nc = "tfvars"', 'z.auto.tfvars': 'c = "auto"', 'env/prod.tfvars': 'd = "prod"',
    };
    assert.deepEqual({ ...first(load(files, 'env/prod.tfvars')) }, { a: 'default', b: 'tfvars', c: 'auto', d: 'prod' });
    assert.deepEqual(load(files).unsetVariables, ['d']);
});

test('fills optional() defaults of object variables', () => {
    const p = load(`variable "pools" {
        type = map(object({ size = optional(string, "Standard_B2s"), count = number }))
        default = { a = { count = 2 } }
      }
      resource "azurerm_x" "x" {
        for_each = var.pools
        size = each.value.size
        name = each.key
      }`);
    assert.deepEqual({ ...first(p) }, { size: 'Standard_B2s', name: 'a' });
});

test('expands count, for_each and dynamic blocks', () => {
    const p = load(`resource "azurerm_a" "a" {
        count = 3
        name = "a-\${count.index}"
      }
      resource "azurerm_b" "b" {
        for_each = toset(["x", "y"])
        name = each.value
      }
      resource "azurerm_c" "c" {
        count = false ? 1 : 0
      }
      resource "azurerm_d" "d" {
        count = azurerm_a.a[0].something
      }
      resource "azurerm_e" "e" {
        dynamic "rule" {
          for_each = [80, 443]
          content { port = rule.value }
        }
      }`);
    const by = Object.fromEntries(p.resources.map(r => [r.type.slice(-1), r]));
    assert.deepEqual(by.a.instances.map(i => i.attrs.name), ['a-0', 'a-1', 'a-2']);
    assert.deepEqual(by.b.instances.map(i => i.attrs.name), ['x', 'y']);
    assert.equal(by.c.instances.length, 0);
    assert.ok(by.d.countUnknown);
    assert.deepEqual(by.e.instances[0].attrs.rule.map(r => r.port), [80, 443]);
});

test('follows local modules in both directions', () => {
    const p = load({
        'main.tf': `module "net" {
            source = "./net"
            for_each = { a = "10.0.0.0/16", b = "10.1.0.0/16" }
            range = each.value
          }
          module "reg" {
            source = "Azure/naming/azurerm"
            version = "0.4.0"
          }
          resource "azurerm_x" "x" {
            subnet_id = module.net["a"].subnet_id
            range = module.net["b"].range
          }`,
        'net/main.tf': `variable "range" {}
          resource "azurerm_subnet" "s" { address_prefixes = [cidrsubnet(var.range, 8, 1)] }
          output "subnet_id" { value = azurerm_subnet.s.id }
          output "range" { value = var.range }`,
    });
    const subnet = p.resources.find(r => r.type === 'azurerm_subnet');
    assert.deepEqual(subnet.instances.map(i => i.attrs.address_prefixes[0]), ['10.0.1.0/24', '10.1.1.0/24']);
    const x = p.resources.find(r => r.type === 'azurerm_x');
    assert.equal(x.instances[0].attrs.range, '10.1.0.0/16');
    assert.deepEqual(x.refs, [{ to: 'module.net.azurerm_subnet.s', via: 'subnet_id' }]);
    assert.deepEqual(p.modules.map(m => [m.name, m.resolved]), [['module.net', true], ['module.reg', false]]);
});

test('survives reference cycles and a module that calls itself', () => {
    const p = load({ 'main.tf': 'locals {\n a = local.b\n b = local.a\n}\nmodule "m" { source = "./m" }\nresource "azurerm_x" "x" { v = local.a }', 'm/main.tf': 'module "m" { source = "../m" }' });
    assert.ok(p.resources[0].instances[0].attrs.v instanceof Unknown);
});

test('reports a broken file and still reads the others', () => {
    const p = load({ 'a.tf': 'resource "azurerm_x" "x" {\n name = "a"\n', 'b.tf': 'resource "azurerm_y" "y" {}' });
    assert.deepEqual(p.resources.map(r => r.type), ['azurerm_y']);
    assert.match(p.problems[0].message, /Line 1: the "resource" block that starts here is never closed/);
});

test('finds root modules, not the modules they use', () => {
    const dir = folder({ 'envs/dev/main.tf': 'module "a" {\n source = "../../modules/a"\n}', 'envs/prod/main.tf': '', 'modules/a/main.tf': '', '.terraform/x/main.tf': '' });
    assert.deepEqual(findRoots(dir).map(d => path.relative(dir, d)), [path.join('envs', 'dev'), path.join('envs', 'prod')]);
});
