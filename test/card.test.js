const test = require('node:test');
const assert = require('node:assert/strict');
const { card } = require('../out/card');

const show = (field, rest) => card({ sections: [{ title: 'Map', fields: [{ key: 'k', label: 'L', ...field }] }], ...rest });
const args = html => [...html.matchAll(/azure-explorer\.set\?([^"]+)"/g)].map(m => JSON.parse(decodeURIComponent(m[1])));

test('a switch carries the opposite value', () => {
    assert.deepEqual(args(show({ type: 'boolean', value: true })), [['k', false]]);
    assert.match(show({ type: 'boolean', value: false }), /azure-explorer-off/);
});

test('up to three choices are links, the current one is not', () => {
    const options = ['auto', 'light', 'dark'].map(value => ({ value, label: value }));
    assert.deepEqual(args(show({ type: 'string', value: 'light', options })), [['k', 'auto'], ['k', 'dark']]);
});

test('other settings show their value and ask for a new one', () => {
    const html = show({ type: 'array', value: ['a', 'b'] });
    assert.match(html, /a,&nbsp;b/);
    assert.deepEqual(args(html), [['k']]);
    assert.match(show({ type: 'string', value: '' }), /none/);
});

test('a value from a workspace cannot add HTML, Markdown or an icon', () => {
    const html = show({ type: 'string', value: '<a href="command:x">[y](command:z)$(zap)\n\nw' });
    assert.doesNotMatch(html, /<a href="command:x|\[y\]|\$\(zap\)|\n\n/);
});

test('the total appears when a map is open', () => {
    assert.match(show({ type: 'string', value: '' }, { total: '€417.36', findings: 1 }), /€417\.36<\/strong> a month, 1 finding</);
});
