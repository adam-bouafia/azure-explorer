const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadProject } = require('../out/terraform.js');
const { findings, missingTags } = require('../out/security.js');

function load(hcl) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azx-'));
    fs.writeFileSync(path.join(dir, 'main.tf'), hcl);
    return loadProject(dir);
}
const ids = hcl => findings(load(hcl)).map(f => f.id).sort();
const block = (type, body = '') => `resource "azurerm_${type}" "x" {\n${body}\n}\n`;
const rule = body => ids(block('network_security_rule', `name = "r"\n direction = "Inbound"\n access = "Allow"\n protocol = "Tcp"\n ${body}`));

test('a storage account on safe provider defaults is not blamed for TLS or HTTPS', () => {
    assert.deepEqual(ids(block('storage_account', 'network_rules { default_action = "Deny" }\n shared_access_key_enabled = false')), []);
});
test('blobs were public by default before provider version 5', () => {
    const versions = v => `terraform {\n required_providers {\n azurerm = {\n source = "hashicorp/azurerm"\n version = "${v}"\n }\n }\n}\n`;
    const account = block('storage_account', 'public_network_access_enabled = false\n shared_access_key_enabled = false');
    assert.deepEqual(ids(versions('~> 4.0') + account), ['public-blobs']);
    assert.deepEqual(ids(versions('~> 5.0') + account), []);
});
test('knows old and new argument names', () => {
    assert.ok(ids(block('storage_account', 'enable_https_traffic_only = false')).includes('http'));
    assert.ok(ids(block('storage_account', 'https_traffic_only_enabled = false')).includes('http'));
    assert.ok(ids(block('storage_account', 'min_tls_version = "TLS1_0"')).includes('old-tls'));
});
test('public access counts when it is left at its default', () => {
    assert.ok(ids(block('mssql_server')).includes('public-network'));
    assert.ok(!ids(block('mssql_server', 'public_network_access_enabled = false')).includes('public-network'));
});
test('says nothing about values it cannot know', () => {
    assert.ok(!ids('variable "p" {}\n' + block('mssql_server', 'public_network_access_enabled = var.p')).includes('public-network'));
});
test('open ports need inbound, allow and an open source', () => {
    assert.deepEqual(rule('source_address_prefix = "*"\n destination_port_range = "22"'), ['ssh-rule r']);
    assert.deepEqual(rule('source_address_prefix = "Internet"\n destination_port_ranges = ["80", "3000-4000"]'), ['db-3306-rule r', 'rdp-rule r']);
    assert.deepEqual(rule('source_address_prefix = "*"\n destination_port_range = "*"'), ['all-ports-rule r']);
    assert.deepEqual(rule('source_address_prefix = "10.0.0.0/8"\n destination_port_range = "22"'), []);
    assert.deepEqual(rule('source_address_prefix = "*"\n destination_port_range = "443"'), []);
    assert.deepEqual(ids(block('network_security_rule', 'direction = "Inbound"\n access = "Deny"\n source_address_prefix = "*"\n destination_port_range = "*"')), []);
});
test('reads rules written inside the security group', () => {
    const inline = 'security_rule {\n name = "a"\n direction = "Inbound"\n access = "Allow"\n source_address_prefix = "0.0.0.0/0"\n destination_port_range = "3389"\n }';
    assert.deepEqual(ids(block('network_security_group', inline)), ['rdp-rule a']);
});
test('checks Windows machines and apps too', () => {
    assert.ok(ids(block('windows_web_app')).includes('http'));
    assert.ok(ids(block('windows_virtual_machine')).includes('host-encryption'));
});
test('finds a password in the code without repeating it', () => {
    const f = findings(load(block('mssql_server', 'administrator_login_password = "hunter2!"'))).find(x => x.id === 'secret');
    assert.equal(f.severity, 'high');
    assert.ok(!JSON.stringify(f).includes('hunter2'));
});
test('tags: ignores case, skips types without tags and values that are not known', () => {
    const missing = hcl => missingTags(load(hcl).resources[0], ['environment', 'owner']);
    assert.deepEqual(missing(block('storage_account', 'tags = { Environment = "dev" }')), ['owner']);
    assert.deepEqual(missing(block('storage_account')), ['environment', 'owner']);
    assert.deepEqual(missing(block('subnet')), []);
    assert.deepEqual(missing('variable "t" {}\n' + block('storage_account', 'tags = var.t')), []);
});
