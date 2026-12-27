/** The price above each resource in the code. */
import { Project } from './terraform';
import { Estimate } from './pricing/estimate';
import { money } from './render';

/** Looks the resources up in the text as it is now, so that the prices stay with them while you type. */
export function lenses(project: Project, estimate: Estimate, file: string, text: string): { line: number; title: string; address: string }[] {
    const lines = text.split('\n'), escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const found = new Map<number, typeof project.resources>();
    for (const r of project.resources.filter(x => x.file === file)) {
        // A node pool that is written inside its cluster is called cluster.pool, and has no line of its own.
        const name = escaped(project.language === 'bicep' ? r.name.split('::').pop()!.split('.')[0] : r.name);
        const head = new RegExp(project.language === 'terraform' ? `^\\s*resource\\s+"${r.type}"\\s+"${name}"` : `^\\s*resource\\s+${name}\\s+'`);
        const line = project.language === 'arm' ? r.line - 1 : lines.findIndex(l => head.test(l));
        if (line >= 0) { found.set(line, [...found.get(line) ?? [], r]); }
    }
    return [...found].flatMap(([line, resources]) => {
        const costs = resources.map(r => estimate.resources.get(r.address)!), priced = costs.filter(c => c.status === 'priced');
        // A module that is used twice is written once, and so are the copies of count and for_each.
        const copies = resources.filter((r, i) => costs[i].status === 'priced' && !r.name.includes('.')).reduce((n, r) => n + r.instances.length, 0);
        const title = priced.length ? `${money(priced.reduce((sum, c) => sum + c.monthly, 0), estimate.currency)} per month${copies > 1 ? ` for ${copies}` : ''}`
            : costs.some(c => c.status === 'usage') ? 'Billed by use' : costs.some(c => c.status === 'unpriced') ? 'No price found' : '';
        return title ? [{ line, title, address: resources[0].address }] : [];
    });
}
