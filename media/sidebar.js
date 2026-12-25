// The view behind the activity bar icon: pick a project, and every setting in one place.
(() => {
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const make = (tag, props, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
  const choice = (list, value) => list.map(o => make('option', { value: o.value, selected: o.value === value }, o.label));
  const open = () => vscode.postMessage({ type: 'open', dir: $('dir').value });
  let drawn = '';

  function field(f) {
    const id = `f-${f.key}`, save = value => vscode.postMessage({ type: 'setting', key: f.key, value });
    if (f.type === 'boolean') {
      return [make('label', { className: 'check' }, make('input', { id, type: 'checkbox', checked: f.value, onchange: e => save(e.target.checked) }), make('span', {}, f.label))];
    }
    const label = make('label', { htmlFor: id }, f.label);
    if (f.options) { return [label, make('select', { id, onchange: e => save(e.target.value) }, ...choice(f.options, f.value))]; }
    const many = f.type === 'array';
    const input = make('input', { id, type: 'text', value: many ? f.value.join(', ') : f.value, onchange: e => save(many ? e.target.value.split(',').map(s => s.trim()).filter(Boolean) : e.target.value.trim()) });
    return many ? [label, input, make('small', {}, 'Separate with commas')] : [label, input];
  }

  addEventListener('message', ({ data }) => {
    if (data.type !== 'show') return;
    $('none').hidden = data.projects.length > 0;
    $('have').hidden = !data.projects.length;
    const chosen = data.dir ?? $('dir').value;
    $('dir').replaceChildren(...choice(data.projects.map(p => ({ value: p.dir, label: p.label })), chosen));
    $('show').hidden = !!data.dir;
    $('total').hidden = !data.total;
    $('total').replaceChildren(make('strong', {}, data.total ?? ''), ` per month, ${data.findings === 1 ? '1 finding' : `${data.findings} findings`}`);
    // Redraw the form only when a value changed, so typing is never interrupted.
    const next = JSON.stringify(data.sections);
    if (next === drawn) return;
    drawn = next;
    const focus = document.activeElement?.id;
    $('settings').replaceChildren(...data.sections.flatMap(s => [make('h2', {}, s.title), ...s.fields.flatMap(field)]));
    if (focus) $(focus)?.focus();
  });
  $('settings').addEventListener('submit', e => e.preventDefault());
  $('show').onclick = open;
  $('dir').onchange = () => { if ($('show').hidden) open(); };
  $('png').onclick = () => vscode.postMessage({ type: 'export', kind: 'png' });
  $('svg').onclick = () => vscode.postMessage({ type: 'export', kind: 'svg' });
  vscode.postMessage({ type: 'ready' });
})();
