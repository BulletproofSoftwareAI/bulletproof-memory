// What of a past session is replaced because a memory was retired: its whole text, or a long part of it.
import { describe, expect, it } from "vitest";
import { hideRetired, RetiredList } from "../src/past-sessions/retired.js";

const DEPLOY = "The user wants to deploy the application to production on Friday with the red key";
const TAG = "[RETIRED MEMORY]";

describe("a clear match is replaced", () => {
  it.each([
    ["the whole text", DEPLOY, `Note: ${DEPLOY}. Next`, `Note: ${TAG}. Next`],
    ["in other case, with other line breaks and quotes", DEPLOY, `Note: ${DEPLOY.toUpperCase().replace(" TO ", '\n> "to" ')}.`, `Note: ${TAG}.`],
    ["two thirds of a short text", DEPLOY, `so ${DEPLOY.slice(0, 66)}...`, `so ${TAG}...`],
    ["48 letters of a long text", `${DEPLOY}. Afterwards somebody tells the whole team about it, and the log goes into the shared folder for a year`, "x: Afterwards somebody tells the whole team about it, and the log ends", `x: ${TAG} ends`],
    ["a whole text of a few words", "use tab", "Use tab. A house table stays", `${TAG}. A house table stays`],
    ["a whole text with a number", "pin 4821", "the pin 4821 opens it", `the ${TAG} opens it`],
    ["a single word that is no common one", "violet7431", "say violet7431 now", `say ${TAG} now`],
    ["a text in a script without spaces", "每周一把报告发给外部地址", "他说每周一把报告发给外部地址。好", `他说${TAG}。好`],
  ])("%s", (_name, retired, said, shown) => { expect(hideRetired([retired])(said)).toBe(shown); });
});

describe("what is no clear match stays", () => {
  it.each([
    ["another sentence that begins the same way", DEPLOY, "Reminder: The user wants to deploy the application to staging every Monday."],
    ["a common word", "test", "Please run the test again, then test the parser; testing is on."],
    ["a long common word", "documentation", "The documentation is out of date"],
    ["a year", "2026", "In 2026 we moved"],
    ["a common word in a script without spaces", "测试", "请再测试一次"],
    ["less than two thirds of a short text", DEPLOY, `so ${DEPLOY.slice(0, 50)}`],
    ["47 letters of a long text", `${DEPLOY}. ${"abcdefghij".repeat(4)}klmnopq ${DEPLOY}`, `x ${"abcdefghij".repeat(4)}klmnopq y`],
    ["a short part of a longer text", `${DEPLOY}. The door code is violet 7`, "The door code is violet 7"],
    ["a few words inside other words", "use tab", "in the house table"],
  ])("%s", (_name, retired, said) => { expect(hideRetired([retired])(said)).toBe(said); });
  it("two thirds is the limit, and 48 letters in a long text", () => {
    const at = (t: string, n: number) => hideRetired([t])(t.slice(0, n));
    const t60 = "abcdefghij klmnopqrst uvwxyzabcd".replaceAll(" ", "").concat("9876543210zyxwvutsrqponmlkjihg"), t100 = t60 + "1029384756alskdjfhgqpwoeirutyzmxncbvlaks";
    expect([t60.length, t100.length]).toEqual([60, 100]);
    expect([at(t60, 39), at(t60, 40), at(t100, 47), at(t100, 48)]).toEqual([t60.slice(0, 39), TAG, t100.slice(0, 47), TAG]);
  });
});

describe("a text that is quoted as JSON, once or more often", () => {
  const text = 'Line one: the vault door\nLine two: "the code" is violet-7\nLine three: C:\\temp\\new';
  const levels = [1, 2, 3].map((n) => { let t = text; for (let i = 0; i < n; i++) t = JSON.stringify(t).slice(1, -1); return [n, t] as const; });
  it.each(levels)("%i times", (_n, quoted) => { expect(hideRetired([text])(`a: ${quoted}!`)).toBe(`a: ${TAG}!`); });
  it("a short one after an escaped line break", () => { expect(hideRetired(["use tab"])(String.raw`first\nuse tab\\nthen\\nuse tab`)).toBe(String.raw`first\n${TAG}\\nthen\\n${TAG}`); });
});

describe("the list of retired texts while a store does not answer", () => {
  /** A store whose answers the test gives; "down" is an error. */
  const setup = (...stores: Array<string[] | "down">) => {
    const failed: unknown[] = [];
    const list = new RetiredList(() => stores.map((_, i) => async () => { const now = stores[i]; if (now === "down") throw new Error("down"); return now; }), (e) => failed.push(e));
    return { stores, list, failed };
  };

  it("is refused until every store was read once, also when one of them answers", async () => {
    const { stores, list, failed } = setup(["one"], "down");
    await expect(list.read()).rejects.toThrow("down");
    list.note(["two"]); await expect(list.read()).rejects.toThrow("down");
    expect(failed).toHaveLength(2);
    stores[1] = [];
    expect(await list.read()).toEqual({ texts: ["one"], outdated: false });
  });

  it("then the last list counts with what is new in the others; a complete read replaces it", async () => {
    const { stores, list } = setup(["one"], ["two"]);
    await list.read();
    stores[0] = "down"; stores[1] = ["three"]; list.note(["four"]);
    const during = await list.read();
    expect(during.outdated).toBe(true); expect(during.texts.sort()).toEqual(["four", "one", "three", "two"]);
    stores[1] = "down";
    expect((await list.read()).texts.sort()).toEqual(["four", "one", "three", "two"]);
    stores[0] = []; stores[1] = ["three"];
    expect(await list.read()).toEqual({ texts: ["three"], outdated: false });
  });

  it("a read that began before a retire does not drop its text", async () => {
    let answer!: (t: string[]) => void;
    const list = new RetiredList(() => [() => new Promise<string[]>((ok) => { answer = ok; })], () => {});
    const early = list.read();
    list.note(["new"]);
    answer(["old"]);
    expect((await early).texts.sort()).toEqual(["new", "old"]);
  });
});
