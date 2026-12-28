/** What a Bicep file and an ARM template have in common once they are read. */
import { Expr } from './hcl';

export interface Loop { over: Expr; item?: string; index?: string }
export interface Declared {
    symbol: string;
    line: number;
    condition?: Expr;
    loop?: Loop;
    /** The object with name, location, properties and so on. */
    body: Expr;
}
export interface ResourceDeclaration extends Declared { type: string; /** How it starts in Bicep: resource x 'type@version' = */ head?: string; existing: boolean; /** Symbol of the resource it is nested in. */ inside?: string }
export interface ModuleDeclaration extends Declared { source: string; /** A template written inside the deployment. */ template?: Template; /** Its expressions see the parameters of the template around it. */ outer?: boolean }
export interface Template {
    file: string;
    params: Map<string, { fallback?: Expr; nullable: boolean; /** What stands above it: @allowed([...]), @minValue(1). */ rules?: Expr[] }>;
    vars: Map<string, Expr>;
    outputs: Map<string, Expr>;
    functions: Map<string, { params: string[]; body: Expr }>;
    resources: ResourceDeclaration[];
    modules: ModuleDeclaration[];
    /** Names that come from another file: import { a, b as c } from './shared.bicep' */
    imports: { from: string; names: Map<string, string>; all?: string }[];
}
export const emptyTemplate = (file: string): Template =>
    ({ file, params: new Map(), vars: new Map(), outputs: new Map(), functions: new Map(), resources: [], modules: [], imports: [] });

/** What an object says for a name, when both are written out. */
export const itemOf = (e: Expr | undefined, key: string): Expr | undefined => e?.t === 'obj' ? e.items.find(([k]) => k.t === 'lit' && k.v === key)?.[1] : undefined;
export const literal = (v: any): Expr => ({ t: 'lit', v });
export const call = (fn: string, args: Expr[], src: string): Expr => ({ t: 'call', fn: `fn:${fn.toLowerCase()}`, args, spread: false, src });
