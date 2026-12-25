/** Everything the panel shows, as plain data. Only named facts leave this file, never whole attributes. */
import { Project } from './terraform';
import { Estimate, formula } from './pricing/estimate';
import { Finding, missingTags } from './security';
import { Graph, Group, facts } from './graph';
import { typeLabel } from './icons';
import { money, summary } from './render';

interface ViewLine { label: string; formula: string; amount: string; meter: string; usage?: string; quantity: number }
interface ViewResource {
    id: string; name: string; type: string; file: string; line: number; status: string; amount: string; share: number;
    lines: ViewLine[]; notes: string[]; reason?: string; facts: [string, string][]; missingTags: string[];
    findings: Finding[]; onMap: string;
}
interface View {
    title: string; language: string; total?: string; summary?: string; warning?: string;
    resources: ViewResource[];
    problems: { file: string; message: string }[];
    unsetVariables: string[]; modules: { name: string; source: string }[]; providers: string[]; backend?: string; requiredVersion?: string;
    hidden: string[]; varFiles: string[]; varFile: string;
}

export function buildView(project: Project, graph: Graph, estimate: Estimate | undefined, findings: Finding[], requiredTags: string[], choice: { files: string[]; file: string }): View {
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
                findings: findings.filter(f => f.address === r.address), onMap: onMap.get(r.address) ?? ''
            };
        }).sort((a, b) => b.share - a.share || a.name.localeCompare(b.name)),
        problems: project.problems, unsetVariables: project.unsetVariables,
        modules: project.modules.filter(m => !m.resolved).map(m => ({ name: m.name, source: m.source })),
        providers: project.providers.map(p => p.version ? `${p.name} ${p.version}` : p.name), backend: project.backend, requiredVersion: project.requiredVersion,
        hidden: graph.hidden, varFiles: choice.files, varFile: choice.file
    };
}
