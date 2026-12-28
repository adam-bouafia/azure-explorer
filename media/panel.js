// The panel: the map on the left, the ledger on the right. All data comes from the extension as a 'show' message.
(() => {
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const send = (type, more) => vscode.postMessage({ type, ...more });
  const SERIOUS = ['critical', 'high'];
  let view, picked = '', chosen = 'now', codeOpen = false, at = { x: 0, y: 0, k: 1 }, size = { w: 1, h: 1 }, touched = false;

  /** el('p.note', 'text') or el('div', {onclick}, child, child) */
  function el(spec, ...parts) {
    const [tag, ...classes] = spec.split('.');
    const node = document.createElement(tag);
    if (classes.length) node.className = classes.join(' ');
    for (const part of parts.flat(Infinity)) {
      if (part === undefined || part === null || part === false) continue;
      if (part.constructor === Object) {
        for (const [k, v] of Object.entries(part)) k.startsWith('on') ? node.addEventListener(k.slice(2), v) : node.setAttribute(k, v);
      } else node.append(part);
    }
    return node;
  }
  const codeLink = (r, text) => el('button.link', { onclick: () => send('open', { file: r.file, line: r.line }) }, text ?? `${r.file}:${r.line}`);

  // Map: position and zoom

  function place() {
    $('paper').style.transform = `translate(${at.x}px, ${at.y}px) scale(${at.k})`;
    $('zoom').textContent = `${Math.round(at.k * 100)}%`;
  }
  function fitAll() {
    const box = $('map').getBoundingClientRect();
    at.k = Math.min(box.width / size.w, box.height / size.h, 1.25);
    at.x = (box.width - size.w * at.k) / 2;
    at.y = Math.max(0, (box.height - size.h * at.k) / 2);
    touched = false;
    place();
  }
  function zoomBy(factor, x, y) {
    const box = $('map').getBoundingClientRect();
    x ??= box.width / 2; y ??= box.height / 2;
    const k = Math.min(4, Math.max(.1, at.k * factor));
    at.x = x - (x - at.x) * k / at.k; at.y = y - (y - at.y) * k / at.k; at.k = k;
    touched = true;
    place();
  }
  $('map').addEventListener('wheel', e => {
    e.preventDefault();
    const box = $('map').getBoundingClientRect();
    zoomBy(Math.exp(-e.deltaY * (e.deltaMode ? .05 : .0015)), e.clientX - box.left, e.clientY - box.top);
  }, { passive: false });
  let drag;
  $('map').addEventListener('pointerdown', e => { if (e.button === 0) drag = { x: e.clientX - at.x, y: e.clientY - at.y, sx: e.clientX, sy: e.clientY, moved: false }; });
  addEventListener('pointermove', e => {
    if (!drag) return;
    if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) drag.moved = true;
    if (!drag.moved) return;
    $('map').classList.add('moving');
    at.x = e.clientX - drag.x; at.y = e.clientY - drag.y; touched = true;
    place();
  });
  let justDragged = false;
  addEventListener('pointerup', () => { justDragged = !!drag?.moved; drag = undefined; $('map').classList.remove('moving'); });
  $('map').addEventListener('click', e => {
    if (justDragged) return;
    const hit = e.target.closest('.node, .group');
    // The costs are those of the code. They would contradict a map with another setup.
    pick(hit ? hit.dataset.id : '', suggested() ? '' : 'cost');
  });
  $('map').addEventListener('dblclick', e => {
    const r = resource(e.target.closest('.node, .group')?.dataset.id);
    if (r) send('open', { file: r.file, line: r.line });
  });
  new ResizeObserver(() => { if (!touched) fitAll(); }).observe($('map'));

  // Selection: one thing at a time, the same on the map and in the ledger

  const resource = id => view?.resources.find(r => r.id === id);
  const suggested = () => !!view?.plan?.setups.length && view.plan.chosen !== 'now' && view.plan.changes.length > 0;
  function pick(id, tab = 'cost') {
    picked = id;
    if (id && tab) showTab(tab);
    drawLedger();
    mark();
    if (id) $('cost').querySelector('[aria-expanded=true]')?.scrollIntoView({ block: 'nearest' });
  }
  function mark() {
    const spot = resource(picked)?.onMap || picked, words = $('search').value.trim().toLowerCase();
    const near = new Set([spot]);
    for (const e of document.querySelectorAll('.edge')) {
      const on = !!spot && (e.dataset.from === spot || e.dataset.to === spot);
      e.classList.toggle('on', on);
      if (on) near.add(e.dataset.from).add(e.dataset.to);
    }
    const matches = new Set(view.resources.filter(r => fits(r, words)).map(r => r.onMap));
    const linked = near.size > 1 && !words;
    for (const e of document.querySelectorAll('.edge')) e.classList.toggle('faded', words ? !(matches.has(e.dataset.from) && matches.has(e.dataset.to)) : linked && !e.classList.contains('on'));
    for (const n of document.querySelectorAll('.node')) {
      n.classList.toggle('picked', n.dataset.id === spot);
      n.classList.toggle('faded', words ? !matches.has(n.dataset.id) : linked && !near.has(n.dataset.id));
    }
    for (const g of document.querySelectorAll('.group')) g.classList.toggle('picked', !!spot && g.dataset.id === spot);
  }
  const fits = (r, words) => !words || `${r.name} ${r.type} ${r.id}`.toLowerCase().includes(words);
  $('search').addEventListener('input', () => { drawLedger(); mark(); });

  // Ledger

  function row(r) {
    const open = r.id === picked, serious = r.findings.some(f => SERIOUS.includes(f.severity)), n = r.findings.length;
    const button = el('button.row', { 'aria-expanded': open, onclick: () => pick(open ? '' : r.id) },
      r.share > 0 && el('i.bar', { style: `width:${r.share * 100}%` }),
      el('span', r.name), el('span.amount', r.amount), el('span.kind', r.type),
      n > 0 && el(`span.mark.${serious ? 'serious' : 'minor'}`, n === 1 ? '1 finding' : `${n} findings`));
    return open ? [button, detail(r)] : [button];
  }
  function detail(r) {
    const usage = l => el('input', {
      type: 'number', min: 0, step: 'any', value: l.quantity || '', placeholder: 'per month', 'aria-label': `${l.label} per month`,
      onchange: e => send('usage', { id: r.id, name: l.usage, amount: e.target.value || 0 })
    });
    const receipt = r.lines.length && el('table.receipt', el('tbody', r.lines.map(l => el('tr', { title: l.meter },
      el('td', l.label, el('small', l.usage && usage(l), l.usage && !l.quantity ? l.formula.replace(/^0 × /, 'at ') : l.formula)), el('td', l.usage && !l.quantity ? '' : l.amount)))),
      r.lines.length > 1 && r.amount && el('tfoot', el('tr', el('td', 'Per month'), el('td', r.amount))));
    return el('div.detail',
      receipt, r.reserved.length > 0 && el('p.note', `Reserved: ${r.reserved.join(', ')} (per month).`), r.reason && el('p', r.reason), r.notes.map(n => el('p.note', n)),
      el('dl', r.facts.map(([k, v]) => [el('dt', k), el('dd', v)]), el('dt', 'Address'), el('dd', r.id), el('dt', 'Code'), el('dd', codeLink(r)),
        r.missingTags.length > 0 && [el('dt', 'Missing tags'), el('dd.minor', r.missingTags.join(', '))]),
      r.findings.map(f => finding(f)));
  }
  function finding(f, r) {
    return el('div.finding', el('p', el(`strong.${SERIOUS.includes(f.severity) ? 'serious' : 'minor'}`, f.severity), ` ${f.title}`), el('span.note', f.fix),
      r && el('button.link', { onclick: () => pick(r.id) }, r.name));
  }
  function drawLedger() {
    const words = $('search').value.trim().toLowerCase();
    const parts = [], priced = view.total !== undefined;
    const group = (title, text, keep) => {
      const found = view.resources.filter(r => keep(r) && fits(r, words));
      if (found.length) parts.push(title ? el('h2', `${title} (${found.length})`) : '', text ? el('p', text) : '', ...found.flatMap(row));
    };
    if (priced) {
      group('', '', r => r.status === 'priced');
      group('Billed by use', 'Not in the total until you fill in an amount per month.', r => r.status === 'usage');
      group('No price found', 'Not in the total. Open one to see why.', r => r.status === 'unpriced');
      group('Paid through another resource', '', r => r.status === 'included');
      group('No charge', '', r => r.status === 'free');
      if (view.since && !words) parts.push(el('h2', { id: 'changes' }, 'Since your last commit'), el('table.receipt', el('tbody', view.since.rows.map(r => el('tr',
        el('td', resource(r.id) ? el('button.link', { onclick: () => pick(r.id) }, r.name) : r.name, el('small', `${r.before} → ${r.after}`)), el('td', r.change)))),
        el('tfoot', el('tr', el('td', 'Per month'), el('td', view.since.total)))));
      if (view.reserved.length && !words) parts.push(el('h2', 'If you reserve'), el('p', 'What you pay per month when you commit to these sizes. Not every resource can be reserved; the others keep their price.'),
        el('table.receipt', el('tbody', el('tr', el('td', 'As it is, no commitment'), el('td', view.total)), view.reserved.map(r => el('tr', el('td', `For ${r.years}`), el('td', r.total))))));
    } else group('', '', () => true);
    if (!parts.length && words) parts.push(el('h2', 'Nothing found'), el('p', `No resource matches "${words}".`));
    $('cost').replaceChildren(...parts);

    const all = view.resources.flatMap(r => r.findings.map(f => [f, r])).filter(([, r]) => fits(r, words));
    const order = ['critical', 'high', 'medium', 'low'];
    all.sort((a, b) => order.indexOf(a[0].severity) - order.indexOf(b[0].severity));
    const untagged = view.resources.filter(r => r.missingTags.length && fits(r, words));
    $('findings').replaceChildren(...all.map(([f, r]) => finding(f, r)),
      ...(untagged.length ? [el('h2', `Missing tags (${untagged.length})`), el('ul.plain', untagged.map(r => el('li', el('button.link', { onclick: () => pick(r.id) }, r.name), ` ${r.missingTags.join(', ')}`)))] : []),
      ...(all.length || untagged.length ? [] : [el('h2', 'No findings'), el('p', 'The checks found nothing in this code. They read the code only, not what runs in Azure.')]));
    $('tab-findings').textContent = `Findings (${all.length})`;
  }
  function drawBudget(currency) {
    const { plan, kept } = view, parts = [];
    $('unit').textContent = currency;
    if (!$('amount').dataset.typing) $('amount').value = plan?.amount ?? '';
    const keep = (r, on) => el('button.link', { 'aria-label': `${on ? 'Keep' : 'Allow changes to'} ${r.name}`, onclick: () => send('keep', { id: r.id, on }) }, on ? 'Keep as it is' : 'Allow changes');
    if (view.total === undefined) parts.push(el('p', 'Prices are switched off or still on their way.'));
    else if (!plan) parts.push(el('p', 'Fill in what you want to spend. You get a setup that fits in it, with what each change saves and what you give up.'));
    else {
      parts.push(el(`p.verdict${plan.setups.some(s => s.fits) ? '' : '.serious'}`, plan.verdict));
      if (plan.setups.length > 1) parts.push(el('fieldset', { id: 'setups' }, el('legend', 'Pick a setup to see it on the map'), plan.setups.map(s => el('label.setup',
        el('input', { type: 'radio', name: 'setup', value: s.id, ...(s.id === plan.chosen && { checked: '' }), onchange: () => send('setup', { id: s.id }) }),
        el('span', s.name), el(`small${s.fits ? '.fits' : ''}`, s.fits ? 'fits' : 'over'), el('span.amount', s.amount), el('small.more', s.room), s.loses && el(`small.more${s.loses.startsWith('You') ? '.minor' : ''}`, s.loses),
        s.sizes.map(x => el('small.more', `${x.name}: `, x.changed ? el('b', x.size) : x.size)), s.more > 0 && el('small.more', `and ${s.more} more, see the code`)))));
      const inCode = plan.changes.some(c => c.sets.length), reserved = plan.changes.some(c => c.reserved), reserving = reserved && !inCode;
      if (plan.changes.length) parts.push(el('h2', 'What changes'), el('table.receipt', el('tbody', el('tr', el('td', 'Now'), el('td', plan.now)),
        plan.changes.map(c => el('tr', el('td', codeLink(resource(c.id), c.name), c.sets.map(s => el('small', s.path && `${s.path}: `, el('s', s.from), ' ', el('b', s.to))), el('small', `${c.what}.`), c.risks.map(risk => el('small.minor', `${risk}.`)), c.sets.length > 0 && keep(c, true)), el('td', `−${c.saving}`)))),
        el('tfoot', el('tr', el('td', 'With these changes'), el('td', plan.after)), el('tr', el('td', 'Budget'), el('td', plan.budget)))),
        inCode && view.language !== 'arm' && [el('p', el('button', { onclick: () => send('apply') }, 'Put the changes in my files')), el('p.note', 'Shows the old and the new code. Save to keep the changes, or undo them.')],
        reserved && el('p.note', `You reserve in the Azure portal, under Reservations. ${reserving ? 'Your code stays the same.' : 'Deploy the new sizes first, then reserve them.'}`));
      if (plan.left.length) parts.push(el('h2', 'What costs the most after that'), el('p.note', 'For less than this, one of these has to go or be replaced by another service.'),
        el('table.receipt', el('tbody', plan.left.map(r => el('tr', el('td', codeLink(resource(r.id), r.name)), el('td', r.amount))))));
      if (plan.code.length) {
        const copy = el('button.link', { onclick: () => { send('copy', { text: `${plan.code.map(l => l.text).join('\n')}\n` }); copy.textContent = 'Copied'; } }, 'Copy the code');
        parts.push(el('details', { ontoggle: e => { codeOpen = e.target.open; }, ...(codeOpen && { open: '' }) }, el('summary', `The code: ${plan.setups.find(s => s.id === plan.chosen).name.toLowerCase()}`),
          el('p.note', `Every resource that costs money, with only the lines that decide the price.${inCode ? ' Lines in colour are new.' : ''}`),
          el('pre', { id: 'code', tabindex: 0, 'aria-label': 'Suggested code' }, plan.code.map(l => el(`span${l.kind && `.${l.kind}`}`, l.text || '\n'))), copy));
      }
      const risky = plan.changes.some(c => c.risks.length);
      parts.push(risky && inCode && el('p.note', `${plan.chosen === 'budget' ? 'Smaller sizes alone do not reach this budget, so some' : 'Some'} changes also give something up. They say what, in colour.`),
        !reserving && el('p.note', 'The code does not say how busy a resource is. Look at its CPU and memory use in Azure before you make it smaller.'),
        inCode && el('p.note', risky ? 'Firewalls and the space for your data are never cut.' : 'Only sizes change. The number of copies, high availability and firewalls stay as you wrote them, and the space for your data never gets smaller.'),
        plan.notCounted > 0 && el('p.note.minor', `${plan.notCounted === 1 ? 'One resource is' : `${plan.notCounted} resources are`} billed by use or without a price, and not fully in these amounts. See Costs.`),
        plan.approximate && !reserving && el('p.note.minor', 'The built-in price list does not have your region. Savings follow East US, and a size may not be sold in your region.'),
        el('p.note', `${reserving ? '' : `Worked out on this computer with the price list of ${plan.asOf}. `}${reserved ? 'Reserved prices come from Microsoft, and are those of today. ' : ''}Your budget${inCode ? ' and these sizes are' : ' is'} not sent anywhere.`));
    }
    if (kept.length) parts.push(el('h2', 'Kept as they are'), el('ul.plain', kept.map(r => el('li', `${r.name} `, keep(r, false)))));
    const onSetup = document.activeElement?.name === 'setup';
    $('plan').replaceChildren(...parts.flat().filter(Boolean));
    if (onSetup) $('plan').querySelector('[name=setup]:checked')?.focus();
  }
  function drawProject() {
    const parts = [];
    const list = (title, text, items) => { if (items.length) parts.push(el('h2', title), text ? el('p', text) : '', el('ul.plain', items.map(i => el('li', i)))); };
    list('Terraform', '', [...view.providers, ...(view.requiredVersion ? [`terraform ${view.requiredVersion}`] : []), ...(view.backend ? [`State kept in ${view.backend}`] : [])]);
    const terraform = view.language === 'terraform';
    list(terraform ? 'Variables without a value' : 'Parameters without a value', `Whatever uses them cannot be priced or checked exactly. Pick a ${terraform ? '.tfvars' : 'parameter'} file, or give them a default.`, view.unsetVariables);
    list('Modules not read', 'Only modules in this workspace are read. What these create is not on the map and not in the total.', view.modules.map(m => `${m.name} from ${m.source}`));
    list('Not drawn', 'Resources of other providers, types you excluded, and resources with a count of 0.', view.hidden);
    $('project').replaceChildren(...(parts.length ? parts : [el('h2', 'Nothing to report')]));
  }

  // Tabs

  const tabs = ['cost', 'findings', 'budget', 'project'];
  function showTab(name) {
    for (const t of tabs) {
      $(t).hidden = t !== name;
      $(`tab-${t}`).setAttribute('aria-selected', t === name);
      $(`tab-${t}`).tabIndex = t === name ? 0 : -1;
    }
  }
  tabs.forEach((t, i) => {
    $(`tab-${t}`).addEventListener('click', () => showTab(t));
    $(`tab-${t}`).addEventListener('keydown', e => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (step) { const next = tabs[(i + step + tabs.length) % tabs.length]; showTab(next); $(`tab-${next}`).focus(); }
    });
  });

  // Toolbar and keys

  $('in').onclick = () => zoomBy(1.25);
  $('out').onclick = () => zoomBy(.8);
  $('zoom').onclick = fitAll;
  $('theme').onclick = () => send('setting', { key: 'theme', value: document.documentElement.className === 'dark' ? 'light' : 'dark' });
  $('png').onclick = () => send('export', { kind: 'png' });
  $('svg').onclick = () => send('export', { kind: 'svg' });
  $('since').onclick = () => { $('search').value = ''; pick(''); showTab('cost'); $('changes').scrollIntoView({ block: 'nearest' }); };
  $('side').onclick = () => {
    const hide = !$('ledger').hidden;
    $('ledger').hidden = hide;
    $('side').textContent = hide ? 'Show costs' : 'Hide costs';
    $('side').setAttribute('aria-expanded', !hide);
  };
  $('currency').onchange = e => send('setting', { key: 'cost.currency', value: e.target.value });
  $('amount').oninput = e => { e.target.dataset.typing = 1; };
  $('amount').onchange = e => { delete e.target.dataset.typing; send('budget', { amount: e.target.value || 0 }); };
  $('up').onchange = e => send('up', { on: e.target.checked });
  $('varfile').onchange = e => send('varFile', { file: e.target.value });
  addEventListener('keydown', e => {
    if (e.key === 'Escape') { $('search').value = ''; pick(''); return; }
    if (/INPUT|SELECT/.test(e.target.tagName) || e.ctrlKey || e.metaKey) return;
    if (e.key === '+' || e.key === '=') zoomBy(1.25);
    else if (e.key === '-') zoomBy(.8);
    else if (e.key === '0') fitAll();
    else if (e.key === '/') { e.preventDefault(); $('search').focus(); }
    else if ((e.key === 'Enter' || e.key === ' ') && e.target.classList?.contains('node')) { e.preventDefault(); pick(e.target.dataset.id); }
  });

  addEventListener('message', ({ data }) => {
    if (data.type !== 'show') return;
    const first = view?.title !== data.view.title, other = !!data.view.plan && data.view.plan.chosen !== chosen;
    if (other) chosen = data.view.plan.chosen;
    view = data.view;
    $('up').checked = data.up;
    if (first || other) picked = '';
    if (first) $('search').value = '';
    document.documentElement.className = data.dark ? 'dark' : 'light';
    $('theme').textContent = data.dark ? 'Light' : 'Dark';
    $('theme').title = `Switch the map and this panel to ${data.dark ? 'light' : 'dark'}`;
    $('paper').innerHTML = data.svg;
    const svg = $('paper').firstElementChild;
    const next = { w: svg.width.baseVal.value, h: svg.height.baseVal.value };
    const resized = next.w !== size.w || next.h !== size.h;
    size = next;
    for (const n of document.querySelectorAll('.node')) {
      const r = resource(n.dataset.id), change = view.plan?.changes.find(c => c.id === n.dataset.id);
      n.setAttribute('tabindex', 0); n.setAttribute('role', 'button');
      n.setAttribute('aria-label', r ? [r.name, r.type, r.amount && `${r.amount} per month`, change && `${change.saving} less in this setup`].filter(Boolean).join(', ') : n.dataset.id);
    }
    $('total').replaceChildren(...(view.total ? [view.total, el('small', ` per month${view.plan ? `, budget ${view.plan.budget}` : ''}`)] : [data.pricing ? 'Fetching prices' : view.title]));
    $('summary').textContent = view.summary ?? '';
    $('since').hidden = !view.since; $('since').textContent = view.since ? `${view.since.total} since your last commit` : '';
    $('warning').hidden = !view.warning; $('warning').textContent = view.warning ?? '';
    $('currency').replaceChildren(...data.currencies.map(c => el('option', { value: c.value, ...(c.value === data.currency && { selected: '' }) }, `${c.value} ${c.label}`)));
    $('vars').hidden = !view.varFiles.length;
    $('varfile').replaceChildren(...['', ...view.varFiles].map(f => el('option', { value: f, ...(f === view.varFile && { selected: '' }) }, f || 'defaults')));
    $('shown').hidden = !suggested();
    if (suggested()) {
      const { name, amount } = view.plan.setups.find(s => s.id === view.plan.chosen);
      $('shown').replaceChildren(el('span', 'On the map: ', el('b', name), `, ${amount} per month in place of ${view.plan.now}.`), el('button.link', { onclick: () => send('setup', { id: 'now' }) }, 'Back to what you have now'));
    }
    $('problems').hidden = !view.problems.length;
    $('problems').replaceChildren(el('p', 'Some files could not be read, so the map and the total are incomplete.'),
      ...view.problems.map(p => codeLink({ file: p.file, line: Number(/^Line (\d+)/.exec(p.message)?.[1] ?? 1) }, `${p.file}: ${p.message}`)));
    const nothing = !document.querySelector('.node, .group');
    $('empty').hidden = !nothing;
    $('empty').textContent = view.problems.length ? 'Nothing to draw until the files above can be read.' : 'No Azure resources in this folder. Add an azurerm resource and save, and it shows up here.';
    drawLedger(); drawBudget(data.currency); drawProject(); mark();
    if (first || resized && !touched) fitAll();
    if (other) $('plan').querySelector('[name=setup]:checked')?.parentElement.scrollIntoView({ block: 'nearest' });
    if (data.pick) pick(data.pick);
    if (data.tab) showTab(data.tab);
  });
  send('ready');
})();
