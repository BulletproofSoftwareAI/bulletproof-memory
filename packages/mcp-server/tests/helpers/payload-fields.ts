// Every field that a store call in src/ can write with text in it, read from the source. A value counts as text unless
// it is written as a fixed word, a number, a flag, an id or a date. What cannot be followed is reported, not left out.
import { readdirSync, readFileSync } from "node:fs";
import { parseSync } from "vite";

type Node = Record<string, any>;
/** What stores a payload: which argument it is, and which one says where. */
const CALLS: Record<string, [payload: number, where: number]> = {
  storePoint: [3, 0], storePointLanded: [3, 0], createPoint: [3, 0], storeDerived: [3, 1], storeNew: [4, 2], storeOver: [4, 1],
  changePayload: [2, 0], updatePayload: [2, 0], saveUpdate: [3, 0], rewriteStored: [3, 0], changeStored: [4, 1], logAudit: [1, 0],
  create: [3, 0], takeOver: [3, 0], setOnCopies: [2, 1], add: [4, 3],
};
/** Requests written out by hand: their `payload` property is what is stored. */
const RAW = /^(qdrantRequest|qdrantFetch|call|setPayload)$/;
const NO_TEXT = /(^|_)(id|ids|at|date|sha256|hash|hashes|count|score|timestamp|ms)$/;

export interface PayloadFields { /** "collection field", or "audit:action field". */ fields: string[]; /** Payloads the source does not show: "file where: expression". */ unresolved: string[] }

export function payloadFields(): PayloadFields {
  const fields = new Set<string>(), unresolved = new Set<string>(), dir = new URL("../../src/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => { const text = readFileSync(new URL(f, dir), "utf8"); return { f, text, ast: parseSync(f, text).program as Node }; });
  const kids = (n: Node): Node[] => Object.entries(n).filter(([k]) => k !== "parent").flatMap(([, v]) => (Array.isArray(v) ? v : [v])).filter((v): v is Node => !!v && typeof v === "object" && typeof v.type === "string");
  const functions = new Map<string, Node[]>();
  for (const { ast } of files) (function link(n: Node) {
    for (const c of kids(n)) { c.parent = n; link(c); }
    const name = n.type === "FunctionDeclaration" ? n.id?.name : n.type === "MethodDefinition" ? n.key?.name : n.type === "VariableDeclarator" && /Function/.test(n.init?.type ?? "") ? n.id?.name : null;
    if (name) functions.set(name, [...(functions.get(name) ?? []), n.type === "MethodDefinition" ? n.value : n.init ?? n]);
  })(ast);
  const bare = (n: Node): Node => (["TSAsExpression", "TSNonNullExpression", "ParenthesizedExpression", "AwaitExpression", "TSSatisfiesExpression", "ChainExpression"].includes(n.type) ? bare(n.expression ?? n.argument) : n);
  const FUNCTION = /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|Program)$/;
  /** What a name was declared as, looking outwards from where it is used. */
  const declared = (name: string, from: Node): Node | null => {
    for (let scope: Node | undefined = from.parent; scope; scope = scope.parent) {
      if (!FUNCTION.test(scope.type) && scope.type !== "BlockStatement" && scope.type !== "SwitchCase") continue;
      let hit: Node | null = null;
      (function find(n: Node) {
        if (hit) return;
        if (n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === name) { hit = n.init ?? null; return; }
        for (const c of kids(n)) if (!FUNCTION.test(c.type)) find(c);
      })(scope);
      if (hit) return hit;
      if ((scope.params ?? []).some((p: Node) => JSON.stringify(p, (k, v) => (k === "parent" ? undefined : v)).includes(`"name":"${name}"`))) return null;
    }
    return null;
  };
  const isPlain = (value: Node): boolean => {
    const n = bare(value);
    if (n.type === "Literal") return true;
    if (n.type === "TemplateLiteral") return n.expressions.length === 0;
    if (n.type === "UnaryExpression" || (n.type === "BinaryExpression" && n.operator !== "+")) return true;
    if (n.type === "ConditionalExpression") return isPlain(n.consequent) && isPlain(n.alternate);
    if (n.type === "LogicalExpression") return isPlain(n.left) && isPlain(n.right);
    if (n.type === "ArrayExpression") return n.elements.every((e: Node | null) => !e || isPlain(e));
    if (n.type === "ObjectExpression") return n.properties.every((p: Node) => p.type === "Property" && isPlain(p.value));
    if (n.type === "MemberExpression") return ["length", "size"].includes(n.property?.name) || NO_TEXT.test(n.property?.name ?? "");
    if (n.type === "CallExpression") return /^(generateUUID|randomUUID|toISOString|now|round|max|min|abs)$/.test(n.callee.property?.name ?? n.callee.name ?? "");
    if (n.type === "Identifier") { const d = declared(n.name, n); return NO_TEXT.test(n.name) || n.name === "undefined" || (d !== null && bare(d).type !== "Identifier" && isPlain(d)); }
    return false;
  };
  for (const { f, text, ast } of files) {
    const src = (n: Node) => text.slice(n.start, n.end).replace(/\s+/g, " ");
    const take = (expr: Node, where: string, home: Node, seen: Set<Node>): void => {
      const n = bare(expr);
      if (seen.has(n)) return;
      seen.add(n);
      const lost = () => { unresolved.add(`${f} ${where}: ${home === ast ? src(n).slice(0, 70) : n.type}`); };
      if (n.type === "ObjectExpression") {
        for (const p of n.properties as Node[]) {
          if (p.type === "SpreadElement") { take(p.argument, where, home, seen); continue; }
          const key = p.computed ? `[${p.key.name ?? p.key.type}]` : p.key.name ?? String(p.key.value);
          if (!NO_TEXT.test(key) && !isPlain(p.value)) fields.add(`${where} ${key}`);
        }
      } else if (n.type === "ConditionalExpression") { take(n.consequent, where, home, seen); take(n.alternate, where, home, seen); }
      else if (n.type === "LogicalExpression") { if (n.operator !== "&&") take(n.left, where, home, seen); take(n.right, where, home, seen); }
      else if (n.type === "Identifier") { const d = declared(n.name, n); if (d) take(d, where, home, seen); else if (n.name !== "undefined") lost(); }
      else if (n.type === "CallExpression") {
        const made = functions.get(n.callee.property?.name ?? n.callee.name ?? "") ?? [];
        if (made.length !== 1) { lost(); return; }
        const body = made[0].body;
        if (body.type !== "BlockStatement") { take(body, where, body, seen); return; }
        (function returns(x: Node) { if (x.type === "ReturnStatement" && x.argument) take(x.argument, where, body, seen); for (const c of kids(x)) if (!FUNCTION.test(c.type)) returns(c); })(body);
      } else if (!(n.type === "Literal")) lost();
    };
    (function visit(n: Node) {
      if (n.type === "CallExpression") {
        const callee = bare(n.callee), name = callee.property?.name ?? callee.name ?? "", at = CALLS[name];
        if (at && n.arguments[at[0]]) {
          const w = src(n.arguments[at[1]]), where = name === "logAudit" ? `audit:${w.replace(/["'`]/g, "")}` : /^\{ collection[,}]/.test(w) ? "collection" : /collection: ([^,}]+)/.exec(w)?.[1].trim() ?? w;
          take(n.arguments[at[0]], where, ast, new Set());
        } else if (RAW.test(name)) {
          const where = /collections\/\$\{([^}]*)\}/.exec(src(n))?.[1] ?? src(n.arguments[0] ?? n).slice(0, 40);
          if (name === "setPayload") { const p = n.arguments[f === "rollback.ts" ? 2 : 1]; if (p) take(p, where, ast, new Set()); }
          else for (const a of n.arguments) (function payloads(x: Node) { if (x.type === "Property" && (x.key.name ?? x.key.value) === "payload") take(x.value, where, ast, new Set()); else for (const c of kids(x)) payloads(c); })(a);
        }
      }
      for (const c of kids(n)) visit(c);
    })(ast);
  }
  return { fields: [...fields].sort(), unresolved: [...unresolved].sort() };
}
