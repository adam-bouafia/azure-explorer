/** The card above the status bar icon: every setting as a link that runs `azure-explorer.set`. */

export interface Field { key: string; type: string; label: string; value: any; options?: { value: string; label: string }[] }
export interface Settings { total?: string; findings?: number; sections: { title: string; fields: Field[] }[] }

const esc = (text: string) => text.replace(/[&<>"'$\\`*_[\]\n]/g, c => `&#${c.charCodeAt(0)};`);
/** Keeps a short value on one line. */
const line = (text: string) => text.length > 40 ? esc(text) : esc(text).replace(/ /g, '&nbsp;');
const link = (command: string, html: string, title = '', args?: any[]) =>
    `<a href="command:azure-explorer.${command}${args ? '?' + encodeURIComponent(JSON.stringify(args)).replace(/'/g, '%27') : ''}" title="${esc(title)}">${html}</a>`;
const quiet = (html: string) => `<span style="color:var(--vscode-descriptionForeground);">${html}</span>`;

function control({ key, type, label, value, options }: Field): string {
    if (type === 'boolean') { return link('set', value ? '$(azure-explorer-on)' : quiet('$(azure-explorer-off)'), `${label}: ${value ? 'on' : 'off'}`, [key, !value]); }
    if (options && options.length <= 3) {
        return options.map(o => o.value === value ? `<strong>$(check)&nbsp;${line(o.label)}</strong>` : link('set', line(o.label), label, [key, o.value])).join('&nbsp;&nbsp;&nbsp;');
    }
    const shown = options?.find(o => o.value === value)?.label ?? (Array.isArray(value) ? value.join(', ') : String(value));
    return link('set', `${line(shown) || 'none'}&nbsp;$(edit)`, `Change: ${label}`, [key]);
}

/** HTML without empty lines, so that Markdown leaves it alone. */
export function card({ total, findings, sections }: Settings): string {
    const row = (left: string, right: string) => `<tr><td>${left}</td><td align="right">${right}</td></tr>`;
    return [
        '<table width="100%">',
        row('<strong>Azure Explorer</strong>', total ? `<strong>${esc(total)}</strong> a month, ${findings} finding${findings === 1 ? '' : 's'}` : ''),
        row(link('generate', '$(azure-explorer) Show map'), `${link('exportPNG', '$(file-media) Save PNG')} &nbsp; ${link('exportSVG', '$(file-code) Save SVG')}`),
        '</table>',
        ...sections.flatMap(({ title, fields }) => ['<hr>', '<table width="100%">', row(`<strong>${esc(title)}</strong>`, ''), ...fields.map(f => row(esc(f.label), control(f))), '</table>'])
    ].join('\n');
}
