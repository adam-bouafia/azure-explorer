import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Project } from './terraform';
import { findRoots, folderOf, isAzureFile, load, pictureOf, rootOf, valueFiles } from './project';
import { atLastCommit } from './git';
import { edits } from './edit';
import { lenses } from './lens';
import { Difference, Estimate, Reserved, Usage, difference, estimate, reserved } from './pricing/estimate';
import { Budget, Plan, choose, fit, withReserved } from './pricing/budget';
import { Finding, SEVERITIES, Severity, findings } from './security';
import { buildGraph } from './graph';
import { layout } from './layout';
import { DARK, LIGHT, money, render } from './render';
import { buildView } from './view';
import { card } from './card';
import { toPng } from './png';

const settings = () => vscode.workspace.getConfiguration('azureExplorer');
const PREFIX = 'azureExplorer.';
const BEFORE = 'azure-explorer-before';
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

/** The new value of a setting, or undefined after Esc. */
async function ask(key: string, context: vscode.ExtensionContext): Promise<any> {
    const p = property(key, context)!, now = settings().get<any>(key);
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
    command('set', async (key: string, value?: any) => {
        if (!property(key, context)) { throw new Error(`Unknown setting ${key}.`); }
        value ??= await ask(key, context);
        if (value !== undefined) { await change(key, value, context); }
    });
    command('exportPNG', async () => explorer.export('png'));
    command('exportSVG', async () => explorer.export('svg'));

    // Behind the price above a resource, so it is not in the list of commands.
    command('show', async (dir: string, address: string) => explorer.open(dir, true, { pick: address }));

    let timer: NodeJS.Timeout | undefined;
    // Also what git and other programs change.
    const files = vscode.workspace.createFileSystemWatcher('**/*.{tf,tfvars,bicep,bicepparam}');
    for (const changed of [files.onDidChange, files.onDidCreate, files.onDidDelete]) { context.subscriptions.push(changed(() => explorer.forget())); }
    context.subscriptions.push(
        files,
        vscode.workspace.registerTextDocumentContentProvider(BEFORE, { provideTextDocumentContent: uri => explorer.before.get(uri.path) }),
        vscode.languages.registerCodeLensProvider({ scheme: 'file', pattern: '**/*.{tf,bicep,json,jsonc}' }, explorer),
        vscode.workspace.onDidSaveTextDocument(document => {
            if (!isAzureFile(document.fileName)) { return; }
            clearTimeout(timer);
            timer = setTimeout(run(() => explorer.saved(document.fileName)), 400);
        }),
        vscode.window.onDidChangeActiveTextEditor(editor => { if (editor && isAzureFile(editor.document.fileName)) { void run(() => explorer.follow(editor.document.fileName))(); } }),
        vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('azureExplorer')) { explorer.drawSettings(); void run(() => explorer.refresh())(); } }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => explorer.drawSettings()),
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

interface Model { project: Project; findings: Finding[]; estimate?: Estimate; plan?: Plan; since?: Difference; reserved?: Reserved[] }
/** What the panel shows first. */
interface Start { tab?: string; pick?: string }

class Explorer implements vscode.CodeLensProvider {
    private panel?: vscode.WebviewPanel;
    private sidebar?: vscode.WebviewView;
    private dir?: string;
    private model?: Model;
    private ready = false;
    private start: Start = {};
    /** The setup on the map: what there is now, or one of the plan. */
    private setup = 'now';
    /** Worked out once per project, until a file or a setting changes. */
    private readonly models = new Map<string, Promise<Model>>();
    private readonly roots = new Map<string, string | undefined>();
    private readonly overBudget = new Set<string>();
    /** The text of files before the plan was filled in, by path. */
    readonly before = new Map<string, string>();
    private readonly forgotten = new vscode.EventEmitter<void>();
    readonly onDidChangeCodeLenses = this.forgotten.event;
    /** Only the newest load may draw: a slow price request must not overwrite a later save. */
    private turn = 0;

    private readonly snapshotFile: string;
    private readonly status = vscode.window.createStatusBarItem('azure-explorer', vscode.StatusBarAlignment.Right);

    constructor(private readonly context: vscode.ExtensionContext) {
        this.snapshotFile = path.join(context.extensionPath, 'data', 'prices.json.gz');
        this.status.name = 'Azure Explorer';
        this.status.text = '$(azure-explorer) Azure Explorer';
        this.status.accessibilityInformation = { label: 'Azure Explorer: map and settings', role: 'button' };
        // A click focuses the item, and this command opens the card of what has the focus. Without it: the side view.
        const show = 'workbench.action.showHover';
        void vscode.commands.getCommands().then(all => { this.status.command = all.includes(show) ? show : 'azure-explorer.sidebar.focus'; });
        context.subscriptions.push(this.status);
        this.drawSettings();
    }

    async open(dir: string, reveal = true, start: Start = {}) {
        this.start = start;
        if (this.dir !== dir) { this.model = undefined; this.setup = 'now'; }
        this.dir = dir;
        if (this.panel) { if (reveal) { this.panel.reveal(); } } else { this.createPanel(); }
        this.panel!.title = `${path.basename(dir)} on Azure`;
        await this.refresh();
    }

    forget() {
        this.models.clear();
        this.roots.clear();
        this.forgotten.fire();
    }

    async refresh() {
        this.forget();
        if (!this.panel || !this.dir) { return; }
        const turn = ++this.turn, dir = this.dir;
        const project = load(dir, this.varFile(dir));
        this.model = { project, findings: findings(project), estimate: undefined };
        // The map is there at once; prices follow when they arrive.
        this.draw(settings().get('cost.showEstimates', true));
        const model = await this.load(dir, this.model);
        if (turn !== this.turn) { return; }
        this.model = model;
        this.draw(false);
        if (!model.estimate) { return; }
        const [since, terms] = await Promise.all([this.since(model, dir), reserved(model.estimate, this.prices()).catch(() => [])]);
        if (turn !== this.turn || !since && !terms.length) { return; }
        const plan = model.plan && await withReserved(model.plan, model.estimate, terms, this.prices()).catch(() => model.plan);
        if (turn !== this.turn) { return; }
        this.model = { ...model, since, reserved: terms, plan };
        this.draw(false);
    }

    /** What the changes since the last commit cost. */
    private async since(model: Model, dir: string): Promise<Difference | undefined> {
        const file = this.varFile(dir);
        const old = await atLastCommit(dir, async root => {
            const project = load(root, file && fs.existsSync(path.join(folderOf(root), file)) ? file : undefined);
            return project.problems.length ? undefined : this.estimated(project);
        });
        // Prices of today against prices of the built-in list would show a change that is not in the code.
        return old && old.warning === model.estimate!.warning && !model.project.problems.length ? difference(old, model.estimate!) : undefined;
    }

    /** An open map goes along when you open a file of another project. */
    async follow(file: string) {
        if (!this.panel || !this.dir) { return; }
        const root = this.shows(file) ? undefined : projectOf(file);
        if (root && root !== this.dir) { await this.open(root, false); }
    }

    /** Modules can be in another folder than the project that is open. */
    private shows(file: string) { return !!this.dir && !!this.model?.project.resources.some(r => path.resolve(folderOf(this.dir!), r.file) === file); }

    async saved(file: string) {
        const dir = projectOf(file);
        if (dir === this.dir || this.shows(file)) { this.setup = 'now'; }
        await this.refresh();
        const picture = settings().get('autoGenerateOnSave', true);
        if (!dir || !picture && !this.budget(dir)?.amount) { return; }
        const model = await this.load(dir);
        void this.warn(model, dir);
        if (!picture) { return; }
        const target = pictureOf(dir, settings().get('outputFileName', 'architecture.png'));
        if (model.project.problems.length || !model.project.resources.some(r => /^(azurerm|arm)_/.test(r.type))) { return; } // keep the last good picture
        await this.write(model, target);
    }

    /** Once, when a save goes over the budget; again only after it was under it. */
    private async warn({ plan, estimate }: Model, dir: string) {
        const over = !!plan && plan.before > plan.budget + 0.005;
        if (!over) { this.overBudget.delete(dir); }
        if (!over || this.overBudget.has(dir)) { return; }
        this.overBudget.add(dir);
        const amount = (n: number) => money(n, estimate!.currency), show = 'Show what fits';
        if (await vscode.window.showWarningMessage(`${label(dir)} costs ${amount(plan.before)} per month. That is ${amount(plan.before - plan.budget)} over your budget of ${amount(plan.budget)}.`, show)) {
            await this.open(dir, true, { tab: 'budget' });
            this.show('budget');
        }
    }

    async provideCodeLenses(document: vscode.TextDocument): Promise<vscode.CodeLens[]> {
        const file = document.fileName;
        if (!settings().get('cost.showInCode', true) || !settings().get('cost.showEstimates', true) || !isAzureFile(file)) { return []; }
        if (!this.roots.has(file)) { this.roots.set(file, projectOf(file)); }
        const dir = this.roots.get(file);
        if (!dir) { return []; }
        const { project, estimate } = await this.load(dir);
        return lenses(project, estimate!, path.relative(folderOf(dir), file), document.getText()).map(({ line, title, address }) =>
            new vscode.CodeLens(new vscode.Range(line, 0, line, 0), { title, tooltip: 'Show it on the map', command: 'azure-explorer.show', arguments: [dir, address] }));
    }

    /** Fills the plan in without saving, and opens the old code next to the new. */
    private async applyPlan(dir: string) {
        const { project } = this.model ?? {}, plan = this.model?.plan && choose(this.model.plan, this.setup);
        if (!project || project.language === 'arm' || !plan?.changes.some(c => c.sets.length)) { return; }
        const read = () => load(dir, this.varFile(dir));
        let filled = edits(read, plan.changes);
        if (filled.also.length) {
            const all = 'Change them too', { also, sharing } = filled;
            const answer = await vscode.window.showWarningMessage(`${also.length === 1 ? 'One more thing changes' : `${also.length} more things change`}, because the code sets several sizes in one place.`,
                { modal: true, detail: `These change too:\n${also.slice(0, 12).map(a => `${a.address} (${a.what})`).join('\n')}${also.length > 12 ? `\nand ${also.length - 12} more` : ''}\n\nThey share a variable, a parameter or a module with: ${sharing.join(', ')}` }, all, 'Leave those out');
            if (!answer) { return; }
            if (answer !== all) {
                filled = edits(read, plan.changes.filter(c => !sharing.includes(c.address)));
                filled.manual.push(...sharing.map(address => ({ address, why: 'left out' })));
            }
        }
        const { files, manual } = filled;
        if (manual.length) { void vscode.window.showWarningMessage(`Not in your files: ${manual.map(m => `${m.address} (${m.why})`).join(', ')}.`); }
        if (!files.size) { return; }
        const documents = new Map(await Promise.all([...files.keys()].map(async f => [f, await vscode.workspace.openTextDocument(vscode.Uri.file(f))] as const)));
        if ([...documents].some(([f, d]) => d.isDirty || d.getText() !== files.get(f)!.text)) { throw new Error('Save your files first: the suggestion belongs to the saved code.'); }
        const edit = new vscode.WorkspaceEdit();
        for (const [file, { edits: list }] of files) {
            const document = documents.get(file)!;
            this.before.set(document.uri.path, document.getText());
            for (const e of list) { edit.replace(document.uri, new vscode.Range(document.positionAt(e.from), document.positionAt(e.to)), e.text); }
        }
        if (!await vscode.workspace.applyEdit(edit)) { throw new Error('VS Code could not change the files. Are they read-only?'); }
        for (const file of files.keys()) {
            const { uri } = documents.get(file)!;
            await vscode.commands.executeCommand('vscode.diff', uri.with({ scheme: BEFORE, query: `${Date.now()}` }), uri, `${path.basename(file)}: before and after`, { viewColumn: this.besideThePanel(), preview: false });
        }
    }

    async export(kind: 'png' | 'svg') {
        const open = this.panel && this.dir, setup = open ? this.setup : 'now', dir = open || await pickRoot();
        if (!dir) { return; }
        const model = open && this.model?.estimate ? this.model : await this.load(dir);
        const suggested = settings().get('outputFileName', 'architecture.png').replace(/\.\w+$/, '') + `${model.plan && choose(model.plan, setup).changes.length ? '-suggestion' : ''}.${kind}`;
        const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(folderOf(dir), suggested)), filters: { [kind.toUpperCase()]: [kind] } });
        if (!target) { return; }
        await this.write(model, target.fsPath, setup);
        const answer = await vscode.window.showInformationMessage(`Saved ${path.basename(target.fsPath)}`, 'Open');
        if (answer) { await vscode.commands.executeCommand('vscode.open', target); }
    }

    private load(dir: string, read?: Model): Promise<Model> {
        let model = this.models.get(dir);
        if (!model) {
            const project = read?.project ?? load(dir, this.varFile(dir));
            this.models.set(dir, model = this.priced({ project, findings: read?.findings ?? findings(project) }, dir));
            model.catch(() => this.models.delete(dir));
        }
        return model;
    }

    private prices() {
        const s = settings();
        return { snapshotFile: this.snapshotFile, cacheDir: this.context.globalStorageUri.fsPath, live: s.get('cost.livePrices', true), currency: s.get('cost.currency', 'USD') };
    }
    private estimated(project: Project) { return estimate(project, this.prices(), settings().get<Usage>('cost.usage', {}), settings().get('cost.region', '')); }

    private async priced(model: Model, dir: string): Promise<Model> {
        const s = settings();
        if (!s.get('cost.showEstimates', true)) { return model; }
        const priced = await this.estimated(model.project), budget = this.budget(dir);
        return { ...model, estimate: priced, plan: budget?.amount ? await fit(model.project, priced, budget, this.snapshotFile, s.get<Usage>('cost.usage', {}), s.get('cost.region', '')) : undefined };
    }

    private drawing(model: Model, setup: string, title?: string) {
        const s = settings(), plan = model.plan && choose(model.plan, setup);
        const threshold = s.get<string>('security.severityThreshold', 'medium');
        const graph = buildGraph(model.project, model.estimate, model.findings, {
            exclude: s.get<string[]>('excludeResourceTypes', []), showSku: s.get('showSKULabels', true), showAddresses: s.get('network.showCIDR', true),
            showLines: s.get('network.showDataFlows', true), showCost: !!model.estimate, changes: plan?.changes,
            threshold: !s.get('security.showBadges', true) ? 'none' : SEVERITIES.includes(threshold as Severity) ? threshold as Severity : 'low'
        });
        const theme = s.get<string>('theme', 'auto'), kind = vscode.window.activeColorTheme.kind;
        const dark = theme === 'dark' || theme === 'auto' && (kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast);
        return { graph, svg: render(layout(graph), { palette: dark ? DARK : LIGHT, title: title && plan?.changes.length ? `${title}, suggestion` : title, estimate: model.estimate && { ...model.estimate, monthly: plan?.after ?? model.estimate.monthly } }), dark };
    }

    private async write(model: Model, file: string, setup = 'now') {
        const { svg } = this.drawing(model, setup, model.project.title);
        await fs.promises.writeFile(file, file.endsWith('.svg') ? svg : await toPng(svg));
    }

    /** Puts a setup on the map. Nothing in the code changes. */
    private show(setup: string) {
        this.setup = setup;
        this.draw(false);
    }

    private draw(pricing: boolean) {
        if (!this.panel || !this.model || !this.ready) { return; }
        const { graph, svg, dark } = this.drawing(this.model, this.setup);
        const root = this.dir!;
        const files = valueFiles(root);
        const tags = settings().get('compliance.showTagBadges', true) ? settings().get<string[]>('compliance.requiredTags', []) : [];
        const view = buildView(this.model.project, graph, this.model.estimate, this.model.findings, tags, { files, file: this.varFile(root) ?? '' }, this.model.plan, this.budget(root)?.keep, this.model.since, this.model.reserved, this.setup);
        void this.panel.webview.postMessage({ type: 'show', svg, dark, pricing, view, currency: settings().get('cost.currency', 'USD'), currencies: options('cost.currency', this.context), up: !!this.budget(root)?.up, ...this.start });
        this.start = {};
        this.drawSettings();
    }

    private varFile(dir: string): string | undefined {
        const file = this.context.workspaceState.get<Record<string, string>>('varFiles', {})[dir];
        return file && fs.existsSync(path.join(folderOf(dir), file)) ? file : undefined;
    }

    /** Kept on this computer: settings can be synced to an account or committed with the code. Each value file has its own budget. */
    private budget(dir: string): Budget | undefined {
        return this.context.workspaceState.get<Record<string, Budget>>('budgets', {})[`${dir}|${this.varFile(dir) ?? ''}`];
    }

    private async setBudget(dir: string, change: Partial<Budget>) {
        const all = this.context.workspaceState.get<Record<string, Budget>>('budgets', {}), now = this.budget(dir) ?? { amount: 0, currency: settings().get('cost.currency', 'USD'), keep: [] };
        await this.context.workspaceState.update('budgets', { ...all, [`${dir}|${this.varFile(dir) ?? ''}`]: { ...now, ...change } });
        await this.refresh();
    }

    private besideThePanel() { return this.panel?.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One; }

    private createPanel() {
        const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
        const panel = vscode.window.createWebviewPanel('azureExplorer', 'Azure Explorer', vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
        this.panel = panel;
        this.ready = false;
        panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg');
        panel.onDidDispose(() => { this.panel = undefined; this.model = undefined; this.dir = undefined; this.drawSettings(); });
        panel.webview.onDidReceiveMessage(m => this.received(m).catch(e => vscode.window.showErrorMessage(`Azure Explorer: ${e.message}`)));
        const uri = (...file: string[]) => panel.webview.asWebviewUri(vscode.Uri.joinPath(media, ...file)).toString();
        panel.webview.html = page('panel', panel.webview.cspSource, uri);
    }

    private async received(m: any) {
        if (m.type === 'setting') { return change(String(m.key), m.value, this.context); }
        if (m.type === 'copy') { return vscode.env.clipboard.writeText(String(m.text)); }
        if (m.type === 'export') { return this.export(m.kind === 'svg' ? 'svg' : 'png'); }
        const dir = this.dir;
        if (!dir) { return; }
        if (m.type === 'ready') {
            this.ready = true;
            this.draw(!this.model?.estimate && settings().get('cost.showEstimates', true));
        } else if (m.type === 'open') {
            const document = await vscode.workspace.openTextDocument(path.resolve(folderOf(dir), String(m.file)));
            const at = new vscode.Position(Math.max(0, Number(m.line) - 1 || 0), 0);
            await vscode.window.showTextDocument(document, { viewColumn: this.besideThePanel(), selection: new vscode.Range(at, at) });
        } else if (m.type === 'usage') {
            const amount = Number(m.amount), usage = settings().get<Usage>('cost.usage', {});
            if (!Number.isFinite(amount) || amount < 0) { return; }
            await settings().update('cost.usage', { ...usage, [m.id]: { ...usage[m.id], [m.name]: amount } }, vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
        } else if (m.type === 'budget') {
            const amount = Number(m.amount);
            if (Number.isFinite(amount) && amount >= 0) { this.setup = 'budget'; await this.setBudget(dir, { amount, currency: settings().get('cost.currency', 'USD') }); }
        } else if (m.type === 'up') {
            await this.setBudget(dir, { up: !!m.on });
        } else if (m.type === 'setup') {
            this.show(String(m.id));
        } else if (m.type === 'apply') {
            await this.applyPlan(dir);
        } else if (m.type === 'keep') {
            const id = String(m.id), others = (this.budget(dir)?.keep ?? []).filter(k => k !== id);
            await this.setBudget(dir, { keep: m.on ? [...others, id] : others });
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
        view.onDidChangeVisibility(() => this.drawSettings());
        view.webview.onDidReceiveMessage(async m => {
            try {
                if (m.type === 'ready') { this.drawSettings(); }
                else if (m.type === 'open') { const dir = allRoots().find(r => r === m.dir); if (dir) { await this.open(dir); } }
                else { await this.received(m); }
            } catch (e: any) { vscode.window.showErrorMessage(`Azure Explorer: ${e.message}`); }
        });
        view.webview.html = page('sidebar', view.webview.cspSource, (...file) => view.webview.asWebviewUri(vscode.Uri.joinPath(media, ...file)).toString());
    }

    /** The card above the status bar icon and the side view show the same settings. */
    drawSettings() {
        const model = this.model?.estimate ? this.model : undefined;
        const state = {
            total: model && money(model.estimate!.monthly, model.estimate!.currency), findings: model?.findings.length,
            sections: sections(this.context).map(({ title, properties }) => ({
                title, fields: Object.entries(properties).filter(([, p]) => p.type !== 'object').map(([id, p]) => {
                    const key = id.slice(PREFIX.length);
                    return { key, type: p.type, label: p.description, value: settings().get(key), options: p.enum && options(key, this.context) };
                })
            }))
        };
        const tooltip = new vscode.MarkdownString(card(state), true);
        tooltip.supportHtml = true;
        tooltip.isTrusted = { enabledCommands: ['set', 'generate', 'exportPNG', 'exportSVG'].map(name => `azure-explorer.${name}`) };
        this.status.tooltip = tooltip;
        if (settings().get('icons.statusBar', true)) { this.status.show(); } else { this.status.hide(); }
        if (this.sidebar?.visible) {
            void this.sidebar.webview.postMessage({ type: 'show', dir: this.dir, projects: allRoots().map(dir => ({ dir, label: label(dir) })), ...state });
        }
    }

}

export function page(name: string, csp: string, uri: (...file: string[]) => string): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    return fs.readFileSync(path.join(__dirname, '..', 'media', `${name}.html`), 'utf8')
        .replace(/\{\{csp\}\}/g, csp).replace(/\{\{nonce\}\}/g, nonce)
        .replace(/\{\{file:([^}]+)\}\}/g, (_, file) => uri(...file.split('/')));
}
