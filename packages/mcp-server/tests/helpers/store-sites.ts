// Every place in src/ that stores a point, read from the source: a new one is found by itself.
import { readdirSync, readFileSync } from "node:fs";

/** `key`: the file and what it stores to, as tests/derived-texts.test.ts names it. `lines`: from the call to the end of its first argument. */
export interface StoreSite { key: string; file: string; line: number }

/** No memory collection: outside what a delete covers. */
const OUTSIDE = /^(ADVANCED_COLLECTIONS\.|FRONTIER_COLLECTIONS\.|DX_COLLECTIONS\.|MULTI_AGENT_COLLECTIONS\.|RED_TEAM_COLLECTIONS\.|COLLECTION$|INHERITANCE_COLLECTIONS\.|[A-Z_]+_COLLECTION$|"memory_links"$|LINKS)/;

export function storeSites(): StoreSite[] {
  const found: StoreSite[] = [], dir = new URL("../../src/", import.meta.url);
  for (const file of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
    const text = readFileSync(new URL(file, dir), "utf8").replace(/^[ \t]*(\/\/|\*|\/\*).*$/gm, "");
    const lineOf = (at: number) => text.slice(0, at).split("\n").length;
    for (const m of text.matchAll(/(?<!function )(?<!async )\b(?:storePoint(?:Landed)?|createPoint)[!?]?\.?\(\s*([^,)]+)/g)) {
      if (!OUTSIDE.test(m[1].trim())) found.push({ key: `${file} ${m[1].trim()}`, file, line: lineOf(m.index) });
    }
    for (const m of text.matchAll(/["'`]PUT["'`][^\n]*\/points(?!\/vectors)[^\n]*/g)) found.push({ key: `${file} raw PUT ${/collections\/\$\{([^}]*)\}/.exec(m[0])?.[1]}`, file, line: lineOf(m.index) });
  }
  return found;
}
