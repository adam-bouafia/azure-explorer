/** What the map can show: a folder with Terraform, a Bicep file or an ARM template. */
import * as fs from 'fs';
import * as path from 'path';
import { Project, loadProject, tfFiles } from './terraform';
import { head, loadDeployment, parameterFiles } from './deployment';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'out', 'build']);
const isTemplate = (root: string) => /\.(bicep|json|jsonc)$/.test(root) && !fs.statSync(root).isDirectory();

export const isAzureFile = (file: string) => /\.(tf|tfvars|bicep|bicepparam)$/.test(file) || /\.jsonc?$/.test(file) && fs.existsSync(file) && /schema\.management\.azure\.com\/schemas\/[^"]*deployment(Template|Parameters)\.json/i.test(head(file));
export const folderOf = (root: string) => isTemplate(root) ? path.dirname(root) : root;
export const load = (root: string, varFile?: string): Project => isTemplate(root) ? loadDeployment(root, varFile) : loadProject(root, varFile);
/** Where the picture goes. The name can come from a workspace's settings, so it must not lead out of the project. */
export function pictureOf(root: string, name: string): string {
    const folder = path.resolve(folderOf(root)), target = path.resolve(folder, name);
    if (!target.startsWith(folder + path.sep)) { throw new Error(`outputFileName must stay inside the project folder: ${name}`); }
    return target;
}
/** Files with values that the user can choose between: test.tfvars, prod.bicepparam, azuredeploy.parameters.json. */
export const valueFiles = (root: string): string[] => isTemplate(root) ? parameterFiles(root)
    : fs.readdirSync(root).filter(f => f.endsWith('.tfvars') && f !== 'terraform.tfvars' && !f.endsWith('.auto.tfvars'));

/** The project a file belongs to, out of these: itself, the one it holds values for, or the nearest one above it. */
export function rootOf(file: string, roots: string[]): string | undefined {
    if (roots.includes(file)) { return file; }
    const holds = roots.find(r => isTemplate(r) && path.dirname(r) === path.dirname(file) && parameterFiles(r).includes(path.basename(file)));
    if (holds) { return holds; }
    const kind = (f: string) => /\.bicep(param)?$/.test(f) ? 'bicep' : /\.jsonc?$/.test(f) ? 'arm' : 'terraform';
    return roots.filter(r => kind(r) === kind(file) && (path.dirname(file) + path.sep).startsWith(folderOf(r) + path.sep))
        .sort((a, b) => folderOf(b).length - folderOf(a).length || Number(/main\.\w+$/.test(b)) - Number(/main\.\w+$/.test(a)))[0];
}

/** Everything in a folder that is deployed by itself. Modules used by another file here are left out. */
export function findRoots(dir: string): string[] {
    const folders: string[] = [], bicep: string[] = [], templates: string[] = [];
    const walk = (d: string, depth: number) => {
        let items: fs.Dirent[];
        try { items = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        const files = items.filter(i => i.isFile()).map(i => i.name);
        if (files.some(f => f.endsWith('.tf'))) { folders.push(d); }
        for (const f of files) {
            const file = path.join(d, f);
            if (f.endsWith('.bicep')) { bicep.push(file); }
            // main.json next to main.bicep is what the Bicep compiler made of it.
            else if (/\.jsonc?$/.test(f) && !files.includes(f.replace(/\.jsonc?$/, '.bicep'))) {
                try { if (/deploymentTemplate\.json/i.test(head(file))) { templates.push(file); } } catch { /* not readable, so not a template for us */ }
            }
        }
        if (depth < 8) { items.filter(i => i.isDirectory() && !i.name.startsWith('.') && !SKIP_DIRS.has(i.name)).forEach(i => walk(path.join(d, i.name), depth + 1)); }
    };
    walk(dir, 0);
    const unused = (all: string[], sources: [string, RegExp][]) => {
        const used = new Set(sources.flatMap(([file, pattern]) => [...fs.readFileSync(file, 'utf8').matchAll(pattern)].map(m => path.resolve(path.dirname(file), m[1]))));
        const roots = all.filter(d => !used.has(d));
        return roots.length ? roots : all;
    };
    return [
        ...unused(folders, folders.flatMap(tfFiles).map(f => [f, /^\s*source\s*=\s*"(\.\.?\/[^"]*)"/gm])),
        ...unused(bicep, bicep.map(f => [f, /^\s*(?:module\s+\w+|import\s.*?\sfrom|using)\s+'([^':]+)'/gm])),
        ...templates,
    ];
}
