/** Everything the panel shows, as plain data. Only named facts leave this file, never whole attributes. */
import { Project } from './terraform';
import { Difference, Estimate, Reserved, formula, term } from './pricing/estimate';
import { Change, Plan, Setup, capacity, choose } from './pricing/budget';
import { named } from './pricing/arm';
import { CodeLine, suggestion } from './pricing/suggestion';
import { Finding, missingTags } from './security';
import { Graph, Group, facts, sizeWith } from './graph';
import { typeLabel } from './icons';
import { money, summary } from './render';

interface ViewLine { label: string; formula: string; amount: string; meter: string; usage?: string; quantity: number }
interface ViewResource {
    id: string; name: string; type: string; file: string; line: number; status: string; amount: string; share: number;
    lines: ViewLine[]; notes: string[]; reason?: string; facts: [string, string][]; missingTags: string[];
    findings: Finding[]; onMap: string; reserved: string[];
}
interface ViewPlan {
    /** The setup on the map and in the code below the list. */
    chosen: string; setups: { id: string; name: string; amount: string; room: string; fits: boolean; loses: string; sizes: { name: string; size: string; changed: boolean }[]; more: number }[];
    budget: string; amount: number; fits: boolean; verdict: string; now: string; after: string; asOf: string; approximate: boolean; notCounted: number;
    code: CodeLine[];
    changes: { id: string; name: string; sets: { path: string; from: string; to: string }[]; what: string; risks: string[]; saving: string; reserved: boolean }[];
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

export function buildView(project: Project, graph: Graph, estimate: Estimate | undefined, findings: Finding[], requiredTags: string[], choice: { files: string[]; file: string }, plan?: Plan, keep: string[] = [], since?: Difference, reserved: Reserved[] = [], setup = 'now'): View {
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
    const chosen = plan && choose(plan, setup);
    const byName = (c: Change) => { const r = project.resources.find(x => x.address === c.address)!; return project.language === 'bicep' && c.sets.length ? named(r.type, r.instances[0], c.sets) : undefined; };
    // Every setup names the same resources, so they can be compared: the ones that change in at least one of them.
    const varying = project.resources.filter(r => plan?.setups.some(s => s.changes.some(c => c.address === r.address)))
        .sort((a, b) => estimate!.resources.get(b.address)!.monthly - estimate!.resources.get(a.address)!.monthly);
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
                reserved: reserved.flatMap(o => o.resources.has(r.address) ? [`${money(o.resources.get(r.address)!, currency)} for ${term(o.years)}`] : [])
            };
        }).sort((a, b) => b.share - a.share || a.name.localeCompare(b.name)),
        since: since?.rows.length ? {
            total: signed(since.total, currency),
            rows: since.rows.map(r => ({
                id: r.address, name: nameOf(r.address), change: signed((r.after ?? 0) - (r.before ?? 0), currency),
                before: r.before === undefined ? 'new' : money(r.before, currency), after: r.after === undefined ? 'removed' : money(r.after, currency)
            }))
        } : undefined,
        reserved: reserved.map(o => ({ years: term(o.years), total: money(o.monthly, currency) })),
        plan: plan && chosen && {
            chosen: chosen.id,
            setups: plan.setups.map(s => ({
                id: s.id, name: s.fits ? NAMES[s.id] : s.id === 'budget' ? NAMES.cheapest : NAMES[s.id].replace('Best', 'Cheapest'), amount: money(s.after, currency), fits: s.fits,
                room: `${money(Math.abs(plan.budget - s.after), currency)} ${s.fits ? 'under' : 'over'} your budget`, loses: lost(s), more: Math.max(0, varying.length - SHOWN),
                sizes: varying.slice(0, SHOWN).map(r => {
                    const change = s.changes.find(c => c.address === r.address);
                    return { name: nameOf(r.address), size: sizeWith(r, change) || 'as it is', changed: !!change };
                })
            })),
            budget: money(plan.budget, currency), amount: plan.budget, fits: chosen.fits, verdict: verdict(plan, currency), now: money(plan.before, currency), after: money(chosen.after, currency),
            asOf: plan.asOf, approximate: plan.approximate, notCounted: [...estimate!.resources.values()].filter(c => c.status === 'unpriced' || c.status === 'usage').length + chosen.changes.filter(c => c.byUse).length,
            code: suggestion(project, estimate!, chosen),
            left: chosen.fits || !chosen.changes.length || chosen.id !== plan.setups.at(-1)!.id ? [] : chosen.left.slice(0, 4).map(x => ({ id: x.address, name: nameOf(x.address), amount: money(x.monthly, currency) })),
            changes: chosen.changes.map(c => ({
                id: c.address, name: nameOf(c.address), saving: money(c.saving, currency), risks: c.risks, reserved: !!c.term, what: [...(c.sets.length ? [capacity(c)] : []), ...c.what].join('. '),
                // An ARM template does not use Terraform's names either, so there the values speak for themselves.
                sets: (byName(c) ?? c.sets.map(x => ({ ...x, path: project.language === 'terraform' ? x.path : '' }))).map(x => ({ path: x.path, from: shown(x.from), to: shown(x.to) }))
            }))
        },
        kept: keep.filter(address => project.resources.some(r => r.address === address)).map(id => ({ id, name: nameOf(id) })),
        problems: project.problems, unsetVariables: project.unsetVariables,
        modules: project.modules.filter(m => !m.resolved).map(m => ({ name: m.name, source: m.source })),
        providers: project.providers.map(p => p.version ? `${p.name} ${p.version}` : p.name), backend: project.backend, requiredVersion: project.requiredVersion,
        hidden: graph.hidden, varFiles: choice.files, varFile: choice.file
    };
}

const NAMES: Record<Setup['id'], string> = { now: 'What you have now', budget: 'Best for your budget', same: 'Same capacity for less', sizes: 'Smaller sizes only', cheapest: 'Cheapest found', reserved1: 'As now, reserved 1 year', reserved3: 'As now, reserved 3 years', both1: 'Best, reserved 1 year', both3: 'Best, reserved 3 years' };
const LOST = ['', 'up to half of the capacity', 'up to three quarters of the capacity', 'most of the capacity'];
/** What a setup gives up, in one line. */
function lost({ changes }: Setup): string {
    const words = [LOST[Math.min(3, Math.max(0, ...changes.map(c => c.halved)))], ...new Set(changes.flatMap(c => c.loses))].filter(Boolean);
    return !changes.length ? '' : words.length ? `You lose: ${words.join(', ')}` : 'About the same capacity';
}
/** Sizes per setup in the list. The rest is in the code. */
const SHOWN = 5;
const signed = (n: number, currency: string) => Math.abs(n) < 0.005 ? money(0, currency) : `${n > 0 ? '+' : '−'}${money(Math.abs(n), currency)}`;
const shown = (v: any): string => v === undefined ? 'not set' : typeof v === 'object' ? 'set' : String(v);

function verdict({ budget, before, after, fits, changes, setups }: Plan, currency: string): string {
    const over = `${money(before - budget, currency)} over.`;
    if (before <= budget + 0.005) { return `Fits, with ${money(budget - before, currency)} to spare.${changes.length ? ' You could pay less for the same capacity.' : ''}`; }
    if (fits) { return `${over} It fits with ${changes.length === 1 ? 'one change' : `${changes.length} changes`}: ${money(after, currency)}.`; }
    // Prices for a reservation come from Microsoft, so they can fit where the built-in list finds nothing.
    const other = setups.find(s => s.fits);
    if (other) { return `${over} It fits ${other.changes.some(c => c.sets.length) ? 'with smaller sizes that you reserve' : 'when you reserve'}: ${money(other.after, currency)}.`; }
    return `${over} ${changes.length ? `The cheapest setup found is ${money(after, currency)}, still ${money(after - budget, currency)} over.` : 'Nothing cheaper is known for these resources.'}`;
}
