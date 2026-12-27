/** The project as it was in the last commit, written to a temporary folder. Uses the git on this computer and changes nothing in the repository. */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { folderOf } from './project';

// shortcut: other files that the code reads with file() are missing here, so what depends on them is unknown.
const READ = ['tf', 'tfvars', 'bicep', 'bicepparam', 'json', 'jsonc', 'tftpl', 'tpl', 'yaml', 'yml'].map(e => `*.${e}`);

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, input = ''): Promise<string> {
    return new Promise((done, failed) => {
        const child = execFile('git', args, { cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024, timeout: 20000, windowsHide: true }, (e, out) => e ? failed(e) : done(out));
        child.stdin?.on('error', () => { /* git stopped early: the exit code says so */ });
        child.stdin?.end(input);
    });
}

/** Calls `use` with the old version of this project. Undefined without git, without a commit, or when nothing changed since. */
export async function atLastCommit<T>(root: string, use: (old: string) => Promise<T>): Promise<T | undefined> {
    const folder = folderOf(root);
    let temp: string | undefined;
    try {
        const [top, prefix = ''] = (await git(folder, ['rev-parse', '--show-toplevel', '--show-prefix'])).split('\n');
        if (!await git(top, ['status', '--porcelain', '--untracked-files=all', '--', ...READ])) { return undefined; }
        temp = fs.mkdtempSync(path.join(os.tmpdir(), 'azure-explorer-'));
        const tree = path.join(temp, 'tree'), index = { GIT_INDEX_FILE: path.join(temp, 'index') };
        await git(top, ['read-tree', 'HEAD'], index);
        await git(top, ['checkout-index', '-z', '--stdin', `--prefix=${tree}/`], index, await git(top, ['ls-files', '-z', '--', ...READ], index));
        const oldFolder = path.join(tree, prefix), old = root === folder ? oldFolder : path.join(oldFolder, path.basename(root));
        if (!fs.existsSync(old)) { return undefined; }
        // Files with values are often kept out of git: then the ones of today count for both.
        const values = fs.readdirSync(folder).filter(f => /\.(tfvars|bicepparam)$|parameters.*\.jsonc?$/.test(f) && !fs.existsSync(path.join(oldFolder, f)));
        const ignored = values.length ? await git(folder, ['check-ignore', '-z', '--stdin'], {}, values.join('\0')).catch(() => '') : '';
        for (const f of ignored.split('\0').filter(Boolean)) { fs.copyFileSync(path.join(folder, f), path.join(oldFolder, f)); }
        return await use(old);
    } catch { return undefined; }
    finally { if (temp) { fs.rmSync(temp, { recursive: true, force: true }); } }
}
