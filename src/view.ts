/** Everything the panel shows, as plain data. Only named facts leave this file, never whole attributes. */
import { Project } from './terraform';
import { Difference, Estimate, Reserved, formula } from './pricing/estimate';
import { Plan } from './pricing/budget';
import { CodeLine, suggestion } from './pricing/suggestion';
import { Finding, missingTags } from './security';
import { Graph, Group, facts } from './graph';
import { typeLabel } from './icons';
import { money, summary } from './render';

interface ViewLine { label: string; formula: string; amount: string; meter: string; usage?: string; quantity: number }
interface ViewResource {
    id: string; name: string; type: string; file: string; line: number; status: string; amount: string; share: number;
    lines: ViewLine[]; notes: string[]; reason?: string; facts: [string, string][]; missingTags: string[];
    findings: Finding[]; onMap: string; reserved: string[];
}
interface ViewPlan {
    budget: string; amount: number; fits: boolean; verdict: string; now: string; after: string; asOf: string; approximate: boolean; notCounted: number;
    code: CodeLine[];
    changes: { id: string; name: string; sets: { path: string; from: string; to: string }[]; what: string; risks: string[]; saving: string }[];
    left: { id: string; name: string; amount: string }[];
}
interface View {
    title: string; language: string; total?: string; summary?: string; warning?: string;
    resources: ViewResource[];
    problems: { file: string; message: string }[];
    unsetVariables: string[]; modules: { name: string; source: string }[]; providers: string[]; backend?: string; requiredVersion?: string;
    since?: { total: string; rows: { id: string; name: string; before: string; after: string; change: string }[] };
    reserved: { years: string; total: string }[];
    plan?: ViewPlan; kept: { id: string; name: string }[];
    hidden: string[]; varFiles: string[]; varFile: string;
}

export function buildView(project: Project, graph: Graph, estimate: Estimate | undefined, findings: Finding[], requiredTags: string[], choice: { files: string[]; file: string }, plan?: Plan, keep: string[] = [], since?: Difference, reserved: Reserved[] = []): View {
    // Which node or box on the map stands for each resource.
    const onMap = new Map<string, string>();
    const names = new Map<string, string>();
    const walk = (g: Group) => {
        if (g.id) { onMap.set(g.id, g.id); names.set(g.id, g.title); }
        for (const n of g.nodes) { names.set(n.id, n.name); [n.id, ...n.parts].forEach(id => onMap.set(id, n.id)); }
        g.groups.forEach(walk);
    };
    walk(graph.root);
    const currency = estimate?.currency ?? 'USD';
    const nameOf = (address: string) => names.get(address) ?? project.resources.find(r => r.address === address)?.name ?? address;
    return {
        title: project.title, language: project.language,
        total: estimate && money(estimate.monthly, currency), summary: estimate && summary(estimate), warning: estimate?.warning,
        resources: project.resources.map(r => {
            const cost = estimate?.resources.get(r.address);
            return {
                id: r.address, name: names.get(r.address) ?? r.name, type: typeLabel(r.type) + (r.countUnknown ? ' ×?' : r.instances.length === 1 ? '' : ` ×${r.instances.length}`),
                file: r.file, line: r.line, status: cost?.status ?? '',
                amount: cost?.status === 'priced' ? money(cost.monthly, currency) : '', share: cost && estimate!.monthly ? cost.monthly / estimate!.monthly : 0,
                lines: (cost?.lines ?? []).map(l => ({ label: l.label, formula: formula(l, currency), amount: money(l.monthly, currency), meter: l.meter, usage: l.usage, quantity: l.quantity })),
                notes: cost?.notes ?? [], reason: cost?.reason, facts: facts(r), missingTags: missingTags(r, requiredTags),
                findings: findings.filter(f => f.address === r.address), onMap: onMap.get(r.address) ?? '',
                reserved: reserved.flatMap(o => o.resources.has(r.address) ? [`${money(o.resources.get(r.address)!, currency)} for ${years(o)}`] : [])
            };
        }).sort((a, b) => b.share - a.share || a.name.localeCompare(b.name)),
        since: since?.rows.length ? {
            total: signed(since.total, currency),
            rows: since.rows.map(r => ({
                id: r.address, name: nameOf(r.address), change: signed((r.after ?? 0) - (r.before ?? 0), currency),
                before: r.before === undefined ? 'new' : money(r.before, currency), after: r.after === undefined ? 'removed' : money(r.after, currency)
            }))
        } : undefined,
        reserved: reserved.map(o => ({ years: years(o), total: money(o.monthly, currency) })),
        plan: plan && {
            budget: money(plan.budget, currency), amount: plan.budget, fits: plan.fits, verdict: verdict(plan, currency), now: money(plan.before, currency), after: money(plan.after, currency),
            asOf: plan.asOf, approximate: plan.approximate, notCounted: [...estimate!.resources.values()].filter(c => c.status === 'unpriced' || c.status === 'usage').length,
            code: suggestion(project, estimate!, plan),
            left: plan.fits ? [] : plan.left.slice(0, 4).map(x => ({ id: x.address, name: nameOf(x.address), amount: money(x.monthly, currency) })),
            changes: plan.changes.map(c => ({
                id: c.address, name: nameOf(c.address), saving: money(c.saving, currency), risks: c.risks, what: [CAPACITY[c.halved] ?? 'A small part of the capacity', ...c.what].join('. '),
                // Bicep and ARM do not use Terraform's names, so there the values speak for themselves.
                sets: c.sets.map(x => ({ path: project.language === 'terraform' ? x.path : '', from: shown(x.from), to: shown(x.to) }))
            }))
        },
        kept: keep.filter(address => project.resources.some(r => r.address === address)).map(id => ({ id, name: nameOf(id) })),
        problems: project.problems, unsetVariables: project.unsetVariables,
        modules: project.modules.filter(m => !m.resolved).map(m => ({ name: m.name, source: m.source })),
        providers: project.providers.map(p => p.version ? `${p.name} ${p.version}` : p.name), backend: project.backend, requiredVersion: project.requiredVersion,
        hidden: graph.hidden, varFiles: choice.files, varFile: choice.file
    };
}

const years = (o: Reserved) => o.years === 1 ? '1 year' : `${o.years} years`;
const signed = (n: number, currency: string) => Math.abs(n) < 0.005 ? money(0, currency) : `${n > 0 ? '+' : '−'}${money(Math.abs(n), currency)}`;
const CAPACITY = ['About the same capacity', 'About half the capacity', 'About a quarter of the capacity', 'About an eighth of the capacity', 'About 1/16 of the capacity'];
const shown = (v: any): string => v === undefined ? 'not set' : typeof v === 'object' ? 'set' : String(v);

function verdict({ budget, before, after, fits, changes }: Plan, currency: string): string {
    const over = `${money(before - budget, currency)} over.`;
    if (before <= budget + 0.005) { return `Fits, with ${money(budget - before, currency)} to spare.${changes.length ? ' You could pay less for the same capacity.' : ''}`; }
    if (fits) { return `${over} It fits with ${changes.length === 1 ? 'one change' : `${changes.length} changes`}: ${money(after, currency)}.`; }
    return `${over} ${changes.length ? `The cheapest setup found is ${money(after, currency)}, still ${money(after - budget, currency)} over.` : 'Nothing cheaper is known for these resources.'}`;
}
