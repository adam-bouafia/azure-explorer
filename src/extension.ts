import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Project } from './terraform';
import { findRoots, folderOf, isAzureFile, load, rootOf, valueFiles } from './project';
import { Estimate, Usage, estimate } from './pricing/estimate';
import { Finding, SEVERITIES, Severity, findings } from './security';
import { buildGraph } from './graph';
import { layout } from './layout';
import { DARK, LIGHT, money, render } from './render';
import { buildView } from './view';
import { toPng } from './png';

const settings = () => vscode.workspace.getConfiguration('azureExplorer');
const PREFIX = 'azureExplorer.';
interface Property { type: string; description: string; enum?: string[]; enumDescriptions?: string[] }
/** The settings as package.json declares them: the side view is built from this list. */
const sections = (context: vscode.ExtensionContext): { title: string; properties: Record<string, Property> }[] => context.extension.packageJSON.contributes.configuration;
const property = (key: string, context: vscode.ExtensionContext) => sections(context).map(s => s.properties[PREFIX + key]).find(Boolean);
const options = (key: string, context: vscode.ExtensionContext) => property(key, context)!.enum!.map((value, i) => ({ value, label: property(key, context)!.enumDescriptions![i] }));

/** Saves a setting where it is already set: in the workspace if it has a value there, else for the user. */
async function change(key: string, value: any, context: vscode.ExtensionContext) {
    const p = property(key, context);
    const valid = p && (p.enum ? p.enum.includes(value) : p.type === 'array' ? Array.isArray(value) && value.every(v => typeof v === 'string') : typeof value === p.type);
    if (!valid) { throw new Error(`Not a valid value for ${key}.`); }
    const inWorkspace = settings().inspect(key)?.workspaceValue !== undefined;
    await settings().update(key, value, inWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
}

type MenuItem = vscode.QuickPickItem & { key?: string; command?: string };
/** Behind the icon in the status bar: the map and every setting. Comes back after each setting, until Esc. */
async function menu(context: vscode.ExtensionContext) {
    for (;;) {
        const shown = (key: string, p: Property) => {
            const value = settings().get<any>(key);
            return p.enum ? options(key, context).find(o => o.value === value)?.label ?? String(value) : p.type === 'boolean' ? value ? 'on' : 'off' : Array.isArray(value) ? value.join(', ') : value;
        };
        const items: MenuItem[] = [
            { label: '$(azure-explorer) Show map', command: 'generate' }, { label: '$(file-media) Save map as PNG', command: 'exportPNG' }, { label: '$(file-code) Save map as SVG', command: 'exportSVG' },
            ...sections(context).flatMap(({ title, properties }): MenuItem[] => [
                { label: title, kind: vscode.QuickPickItemKind.Separator },
                ...Object.entries(properties).filter(([, p]) => p.type !== 'object').map(([id, p]) => ({ label: p.description, description: shown(id.slice(PREFIX.length), p), key: id.slice(PREFIX.length) }))
            ])
        ];
        const pick = await vscode.window.showQuickPick(items, { title: 'Azure Explorer', placeHolder: 'Open the map or change a setting', matchOnDescription: true });
        if (pick?.command) { await vscode.commands.executeCommand(`azure-explorer.${pick.command}`); }
        if (!pick?.key) { return; }
        const value = await ask(pick.key, context);
        if (value !== undefined) { await change(pick.key, value, context); }
    }
}

/** The new value of a setting, or undefined after Esc. */
async function ask(key: string, context: vscode.ExtensionContext): Promise<any> {
    const p = property(key, context)!, now = settings().get<any>(key);
    if (p.type === 'boolean') { return !now; }
    if (p.enum) { return (await vscode.window.showQuickPick(options(key, context).map(o => ({ ...o, description: o.value === now ? 'now' : '' })), { title: p.description }))?.value; }
    const many = p.type === 'array';
    const text = await vscode.window.showInputBox({ title: p.description, prompt: many ? 'Separate with commas' : undefined, value: many ? now.join(', ') : now });
    return many ? text?.split(',').map(s => s.trim()).filter(Boolean) : text?.trim();
}

/** "shop/infra": the project's folder, starting at the workspace folder. */
const label = (dir: string) => {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(dir));
    return folder ? path.join(folder.name, path.relative(folder.uri.fsPath, dir)) : dir;
};
/** Every project in the workspace. */
const allRoots = () => (vscode.workspace.workspaceFolders ?? []).flatMap(f => findRoots(f.uri.fsPath));

export function activate(context: vscode.ExtensionContext) {
    const explorer = new Explorer(context);
    const run = (work: (...args: any[]) => Promise<void>) => async (...args: any[]) => {
        try { await work(...args); } catch (e: any) { vscode.window.showErrorMessage(`Azure Explorer: ${e.message}`); }
    };
    const command = (name: string, work: (...args: any[]) => Promise<void>) => context.subscriptions.push(vscode.commands.registerCommand(`azure-explorer.${name}`, run(work)));
    command('generate', async (file?: vscode.Uri) => { const dir = (file?.fsPath && projectOf(file.fsPath)) || await pickRoot(); if (dir) { await explorer.open(dir); } });
    command('generateFromFolder', async (at?: vscode.Uri) => { const dir = at && isAzureFile(at.fsPath) ? projectOf(at.fsPath) : await pickRoot(at?.fsPath); if (dir) { await explorer.open(dir); } });
    command('menu', () => menu(context));
    command('exportPNG', async () => explorer.export('png'));
    command('exportSVG', async () => explorer.export('svg'));

    const status = vscode.window.createStatusBarItem('azure-explorer', vscode.StatusBarAlignment.Right);
    status.name = 'Azure Explorer';
    status.text = '$(azure-explorer) Azure Explorer';
    status.tooltip = 'Open the Azure map or change its settings';
    status.command = 'azure-explorer.menu';
    status.show();
    context.subscriptions.push(status);

    let timer: NodeJS.Timeout | undefined;
    context.subscriptions.push(
        vscode.workspace.onDidSaveTextDocument(document => {
            if (!isAzureFile(document.fileName)) { return; }
            clearTimeout(timer);
            timer = setTimeout(run(() => explorer.saved(document.fileName)), 400);
        }),
        vscode.window.onDidChangeActiveTextEditor(editor => { if (editor && isAzureFile(editor.document.fileName)) { void run(() => explorer.follow(editor.document.fileName))(); } }),
        vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('azureExplorer')) { explorer.drawSidebar(); void run(() => explorer.refresh())(); } }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => explorer.drawSidebar()),
        vscode.window.registerWebviewViewProvider('azure-explorer.sidebar', { resolveWebviewView: view => explorer.showSidebar(view) }),
        vscode.window.onDidChangeActiveColorTheme(() => run(() => explorer.refresh())())
    );
}

/** The project to show: the only one there is, or the one the user picks. */
async function pickRoot(inside?: string): Promise<string | undefined> {
    const folders = inside ? [inside] : (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
    if (!folders.length) { throw new Error('Open a folder with Terraform, Bicep or ARM files first.'); }
    const roots = folders.flatMap(findRoots);
    if (!roots.length) { throw new Error(`No Terraform, Bicep or ARM files in ${folders.map(f => path.basename(f)).join(', ')}.`); }
    if (roots.length === 1) { return roots[0]; }
    const active = vscode.window.activeTextEditor?.document.fileName ?? '';
    const near = rootOf(active, roots);
    const rank = (dir: string) => dir === near ? 0 : 1;
    const items = roots.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).map(dir => ({ label: path.basename(dir), description: label(dir), dir }));
    return (await vscode.window.showQuickPick(items, { placeHolder: 'Which project?', matchOnDescription: true }))?.dir;
}

/** The project a file belongs to. */
function projectOf(file: string): string | undefined {
    const workspace = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath, folder = path.dirname(file);
    if (/\.tf(vars)?$/.test(file) && workspace && !settings().get('scopeToFolder', true)) { return workspace; }
    return rootOf(file, findRoots(workspace ?? folder)) ?? (/\.(bicep|jsonc?)$/.test(file) ? file : folder);
}

interface Model { project: Project; findings: Finding[]; estimate?: Estimate }

class Explorer {
    private panel?: vscode.WebviewPanel;
    private sidebar?: vscode.WebviewView;
    private dir?: string;
    private model?: Model;
    private ready = false;
    /** Only the newest load may draw: a slow price request must not overwrite a later save. */
    private turn = 0;

    constructor(private readonly context: vscode.ExtensionContext) { }

    async open(dir: string, reveal = true) {
        if (this.dir !== dir) { this.model = undefined; }
        this.dir = dir;
        if (this.panel) { if (reveal) { this.panel.reveal(); } } else { this.createPanel(); }
        this.panel!.title = `${path.basename(dir)} on Azure`;
        await this.refresh();
    }

    async refresh() {
        if (!this.panel || !this.dir) { return; }
        const turn = ++this.turn, dir = this.dir;
        const project = load(dir, this.varFile(dir));
        this.model = { project, findings: findings(project), estimate: undefined };
        // The map is there at once; prices follow when they arrive.
        this.draw(settings().get('cost.showEstimates', true));
        const model = await this.priced(this.model);
        if (turn !== this.turn) { return; }
        this.model = model;
        this.draw(false);
    }

    /** An open map goes along when you open a file of another project. */
    async follow(file: string) {
        if (!this.panel || !this.dir) { return; }
        const inside = this.model?.project.resources.some(r => path.resolve(folderOf(this.dir!), r.file) === file);
        const root = inside ? undefined : projectOf(file);
        if (root && root !== this.dir) { await this.open(root, false); }
    }

    async saved(file: string) {
        await this.refresh();
        if (!settings().get('autoGenerateOnSave', true)) { return; }
        const dir = projectOf(file), name = settings().get('outputFileName', 'architecture.png');
        if (!dir) { return; }
        const folder = folderOf(dir), target = path.resolve(folder, name);
        if (!target.startsWith(folder + path.sep)) { throw new Error(`outputFileName must stay inside the project folder: ${name}`); }
        const model = await this.load(dir);
        if (model.project.problems.length || !model.project.resources.some(r => /^(azurerm|arm)_/.test(r.type))) { return; } // keep the last good picture
        await this.write(model, target);
    }

    async export(kind: 'png' | 'svg') {
        const dir = this.panel && this.dir ? this.dir : await pickRoot();
        if (!dir) { return; }
        const model = this.dir === dir && this.model?.estimate ? this.model : await this.load(dir);
        const suggested = settings().get('outputFileName', 'architecture.png').replace(/\.\w+$/, '') + `.${kind}`;
        const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(folderOf(dir), suggested)), filters: { [kind.toUpperCase()]: [kind] } });
        if (!target) { return; }
        await this.write(model, target.fsPath);
        const open = await vscode.window.showInformationMessage(`Saved ${path.basename(target.fsPath)}`, 'Open');
        if (open) { await vscode.commands.executeCommand('vscode.open', target); }
    }

    private async load(dir: string): Promise<Model> {
        const project = load(dir, this.varFile(dir));
        return this.priced({ project, findings: findings(project) });
    }

    private async priced(model: Model): Promise<Model> {
        const s = settings();
        if (!s.get('cost.showEstimates', true)) { return model; }
        const data = this.context.extensionPath;
        return {
            ...model, estimate: await estimate(model.project, {
                snapshotFile: path.join(data, 'data', 'prices.json.gz'), cacheDir: this.context.globalStorageUri.fsPath,
                live: s.get('cost.livePrices', true), currency: s.get('cost.currency', 'USD')
            }, s.get<Usage>('cost.usage', {}), s.get('cost.region', ''))
        };
    }

    private drawing(model: Model, title?: string) {
        const s = settings();
        const threshold = s.get<string>('security.severityThreshold', 'medium');
        const graph = buildGraph(model.project, model.estimate, model.findings, {
            exclude: s.get<string[]>('excludeResourceTypes', []), showSku: s.get('showSKULabels', true), showAddresses: s.get('network.showCIDR', true),
            showLines: s.get('network.showDataFlows', true), showCost: !!model.estimate,
            threshold: !s.get('security.showBadges', true) ? 'none' : SEVERITIES.includes(threshold as Severity) ? threshold as Severity : 'low'
        });
        const theme = s.get<string>('theme', 'auto'), kind = vscode.window.activeColorTheme.kind;
        const dark = theme === 'dark' || theme === 'auto' && (kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast);
        return { graph, svg: render(layout(graph), { palette: dark ? DARK : LIGHT, title, estimate: model.estimate }), dark };
    }

    private async write(model: Model, file: string) {
        const { svg } = this.drawing(model, model.project.title);
        await fs.promises.writeFile(file, file.endsWith('.svg') ? svg : await toPng(svg));
    }

    private draw(pricing: boolean) {
        if (!this.panel || !this.model || !this.ready) { return; }
        const { graph, svg, dark } = this.drawing(this.model);
        const root = this.dir!;
        const files = valueFiles(root);
        const tags = settings().get('compliance.showTagBadges', true) ? settings().get<string[]>('compliance.requiredTags', []) : [];
        const view = buildView(this.model.project, graph, this.model.estimate, this.model.findings, tags, { files, file: this.varFile(root) ?? '' });
        void this.panel.webview.postMessage({ type: 'show', svg, dark, pricing, view, currency: settings().get('cost.currency', 'USD'), currencies: options('cost.currency', this.context) });
        this.drawSidebar();
    }

    private varFile(dir: string): string | undefined {
        const file = this.context.workspaceState.get<Record<string, string>>('varFiles', {})[dir];
        return file && fs.existsSync(path.join(folderOf(dir), file)) ? file : undefined;
    }

    private createPanel() {
        const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
        const panel = vscode.window.createWebviewPanel('azureExplorer', 'Azure Explorer', vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
        this.panel = panel;
        this.ready = false;
        panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg');
        panel.onDidDispose(() => { this.panel = undefined; this.model = undefined; this.dir = undefined; this.drawSidebar(); });
        panel.webview.onDidReceiveMessage(m => this.received(m).catch(e => vscode.window.showErrorMessage(`Azure Explorer: ${e.message}`)));
        const uri = (...file: string[]) => panel.webview.asWebviewUri(vscode.Uri.joinPath(media, ...file)).toString();
        panel.webview.html = page('panel', panel.webview.cspSource, uri);
    }

    private async received(m: any) {
        if (m.type === 'setting') { return change(String(m.key), m.value, this.context); }
        if (m.type === 'export') { return this.export(m.kind === 'svg' ? 'svg' : 'png'); }
        const dir = this.dir;
        if (!dir) { return; }
        if (m.type === 'ready') {
            this.ready = true;
            this.draw(!this.model?.estimate && settings().get('cost.showEstimates', true));
        } else if (m.type === 'open') {
            const document = await vscode.workspace.openTextDocument(path.resolve(folderOf(dir), String(m.file)));
            const at = new vscode.Position(Math.max(0, Number(m.line) - 1 || 0), 0);
            const beside = this.panel?.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
            await vscode.window.showTextDocument(document, { viewColumn: beside, selection: new vscode.Range(at, at) });
        } else if (m.type === 'usage') {
            const amount = Number(m.amount), usage = settings().get<Usage>('cost.usage', {});
            if (!Number.isFinite(amount) || amount < 0) { return; }
            await settings().update('cost.usage', { ...usage, [m.id]: { ...usage[m.id], [m.name]: amount } }, vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
        } else if (m.type === 'varFile') {
            const all = this.context.workspaceState.get<Record<string, string>>('varFiles', {});
            await this.context.workspaceState.update('varFiles', { ...all, [dir]: String(m.file) });
            await this.refresh();
        }
    }

    // The view behind the icon in the activity bar.

    showSidebar(view: vscode.WebviewView) {
        const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
        this.sidebar = view;
        view.webview.options = { enableScripts: true, localResourceRoots: [media] };
        view.onDidDispose(() => { this.sidebar = undefined; });
        view.onDidChangeVisibility(() => this.drawSidebar());
        view.webview.onDidReceiveMessage(async m => {
            try {
                if (m.type === 'ready') { this.drawSidebar(); }
                else if (m.type === 'open') { const dir = this.roots().find(r => r === m.dir); if (dir) { await this.open(dir); } }
                else { await this.received(m); }
            } catch (e: any) { vscode.window.showErrorMessage(`Azure Explorer: ${e.message}`); }
        });
        view.webview.html = page('sidebar', view.webview.cspSource, (...file) => view.webview.asWebviewUri(vscode.Uri.joinPath(media, ...file)).toString());
    }

    drawSidebar() {
        if (!this.sidebar?.visible) { return; }
        const model = this.model?.estimate ? this.model : undefined;
        void this.sidebar.webview.postMessage({
            type: 'show', dir: this.dir, projects: this.roots().map(dir => ({ dir, label: label(dir) })),
            total: model && money(model.estimate!.monthly, model.estimate!.currency), findings: model?.findings.length,
            sections: sections(this.context).map(({ title, properties }) => ({
                title, fields: Object.entries(properties).filter(([, p]) => p.type !== 'object').map(([key, p]) => ({
                    key: key.slice(PREFIX.length), type: p.type, label: p.description, value: settings().get(key.slice(PREFIX.length)), options: p.enum?.map((value, i) => ({ value, label: p.enumDescriptions?.[i] ?? value }))
                }))
            }))
        });
    }

    private roots(): string[] { return allRoots(); }
}

export function page(name: string, csp: string, uri: (...file: string[]) => string): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    return fs.readFileSync(path.join(__dirname, '..', 'media', `${name}.html`), 'utf8')
        .replace(/\{\{csp\}\}/g, csp).replace(/\{\{nonce\}\}/g, nonce)
        .replace(/\{\{file:([^}]+)\}\}/g, (_, file) => uri(...file.split('/')));
}
