// What of a past session is replaced because a memory was retired: its whole text, or a long part of it.
import { describe, expect, it } from "vitest";
import { hideRetired, RetiredList, stillValid } from "../src/past-sessions/retired.js";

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

describe("a memory without letters or digits", () => {
  it.each([
    ["symbols", "\u26a0\ufe0f \u26a0\ufe0f"],
    ["spaces and line breaks", " \n\t \r\n "],
    ["written escapes", String.raw`\r\n \t`],
    ["punctuation", "... --- !!!"],
    ["nothing", ""],
  ])("replaces nothing: %s", (_name, retired) => {
    const said = `The \u26a0\ufe0f \u26a0\ufe0f red key ${String.raw`\r\n \t`} ... --- !!! opens it`;
    expect(hideRetired([retired])(said)).toBe(said);
    expect(hideRetired([retired, "red key"])(said)).toBe(said.replace("red key", TAG));
  });
  it("an empty passage is in no valid memory, and the search for it ends", () => { expect(stillValid(["", "redkey"], ["the red key"])).toEqual(new Set(["redkey"])); });
  it("a written escape is not a word", () => { expect(hideRetired([String.raw`\n test \n`])("please test it")).toBe("please test it"); });
});

describe("only whole words", () => {
  const LONG = "The proxy for the main office in Berlin uses port 80";
  it.each([
    ["at the end", "Use port 80", "Use port 8080 for the proxy"],
    ["at the start", "use port 80", "Reuse port 80 for the proxy"],
    ["a code in a longer one", "violet7431", "say violet74310 or ultraviolet7431"],
    ["23 letters", "abcdefghij klmnopqrstuvw", "abcdefghij klmnopqrstuvwx"],
  ])("a short text stays inside other words: %s", (_name, retired, said) => { expect(hideRetired([retired])(said)).toBe(said); });
  it("and is replaced beside them", () => { expect(hideRetired(["Use port 80"])("Use port 8080, not: use port 80!")).toBe(`Use port 8080, not: ${TAG}!`); });
  it("a long part ends and begins with a whole word", () => {
    expect(hideRetired([LONG])(`x ${LONG}80 y`)).toBe(`x ${TAG} 8080 y`);
    expect(hideRetired([LONG])(`x Ba${LONG.toLowerCase()} y`)).toBe(`x Bathe ${TAG} y`);
    expect(hideRetired([LONG])(`x ${LONG} y`)).toBe(`x ${TAG} y`);
  });
  it("a text that breaks off in the middle of a word is replaced to its end", () => { expect(hideRetired([LONG])(`x ${LONG.slice(6, 46)}`)).toBe(`x ${TAG}`); });
  it("a part that is long enough only with the cut word stays", () => {
    const at = "abcdefghij klmnopqrst uvwxyz"; // 26 letters; with the last word cut off 20
    expect(hideRetired([at])(`${at}abc`)).toBe(`${at}abc`);
  });
  it("one long word is replaced inside a longer one too", () => {
    const word = "0123456789abcdefghijklmnopqrstuv";
    expect(hideRetired([word])(`x${word}y`)).toBe(`x${TAG}y`);
  });
  it("a valid memory protects a passage only with whole words", () => {
    const passage = LONG.toLowerCase().replaceAll(" ", "");
    expect(stillValid([passage, "useport80"], [`${LONG}80`, "Use port 8080"])).toEqual(new Set());
    expect(stillValid([passage, "useport80"], [`Yes. ${LONG}.`, "Now use port 80."])).toEqual(new Set([passage, "useport80"]));
  });
});

describe("a point, comma or colon inside a number", () => {
  it.each([
    ["Use node 22", "We said: Use node 22.3 for this"], ["Use node 22", "Use node 22,5"], ["Use port 80", "Use port 80:90"],
    ["Use react 18.3", "Use react 18.3.1"], ["2 replicas are enough", "1.2 replicas are enough"],
  ])("does not end it: %s in %s", (retired, said) => { expect(hideRetired([retired])(said)).toBe(said); });
  it.each([
    ["Use node 22. Then go on", ". Then go on"], ["Use node 22.", "."], ["Use node 22, 23 or 24", ", 23 or 24"], ["Use node 22:\n3 servers", ":\n3 servers"],
    [String.raw`Use node 22.\n3 servers`, String.raw`.\n3 servers`], ["Use node 22...3 servers", "...3 servers"], ["Use node 22.x", ".x"], ["Use node 22-alpine", "-alpine"],
  ])("ends it anywhere else: %s", (said, rest) => { expect(hideRetired(["Use node 22"])(said)).toBe(TAG + rest); });
  it("a valid memory with another number does not protect the text", () => {
    expect(stillValid(["usenode22"], ["Use node 22.3"])).toEqual(new Set());
    expect(stillValid(["usenode22"], ["Use node 22. Always."])).toEqual(new Set(["usenode22"]));
  });
  it("a long part ends before such a number", () => {
    const long = "The proxy for the main office in Berlin uses port 80";
    expect(hideRetired([long])(`x ${long}.5 y`)).toBe(`x ${TAG} 80.5 y`);
  });
});

it("a valid memory with an address protects the passage in which that address is masked", () => {
  const text = "Write to ann@example.com about the report", shown = "Write to [EMAIL] about the report", found = new Set<string>();
  expect(hideRetired([text], { found })(shown)).toBe(TAG);
  const keep = stillValid(found, [`${text}.`]);
  expect(hideRetired([text], { keep })(shown)).toBe(shown);
});

describe("scripts that put no space between words", () => {
  it.each([["Chinese", "\u4eba\u5de5\u667a\u80fd"], ["Thai", "\u0e1b\u0e23\u0e30\u0e40\u0e17\u0e28\u0e44\u0e17\u0e22"], ["Japanese", "\u30c7\u30fc\u30bf\u30d9\u30fc\u30b9"]])("a single word stays: %s", (_name, word) => {
    expect(hideRetired([word])(`x ${word} y`)).toBe(`x ${word} y`);
  });
  it.each([["Chinese", "\u4f7f\u7528\u5236\u8868\u7b26"], ["Thai", "\u0e43\u0e0a\u0e49\u0e41\u0e17\u0e47\u0e1a"]])("a text of a few words is replaced, also between other letters of the script: %s", (_name, text) => {
    expect(hideRetired([text])(`x ${text} y`)).toBe(`x ${TAG} y`);
    const more = text[0];
    expect(hideRetired([text])(more + text + more)).toBe(more + TAG + more);
    expect(hideRetired([text])(`VPN${text}8`)).toBe(`VPN${TAG}8`);
  });
});

describe("accents", () => {
  const text = "Schl\u00fcssel f\u00fcr Caf\u00e9";
  it("one character or two make no difference, on either side", () => {
    for (const a of ["NFC", "NFD"]) for (const b of ["NFC", "NFD"]) expect(hideRetired([text.normalize(a)])(`x ${text.normalize(b)}! y`), `${a} ${b}`).toBe(`x ${TAG}! y`);
    expect(hideRetired([text])(String.raw`x Schlu\u0308ssel fu\\u0308r CAFE\u0301! y`)).toBe(`x ${TAG}! y`);
    expect(stillValid(["schl\u00fcsself\u00fcrcaf\u00e9"], [text.normalize("NFD")]).size).toBe(1);
  });
  it("Korean, in syllables or in single letters", () => {
    const korean = "\ube68\uac04 \uc5f4\uc1e0";
    expect(hideRetired([korean])(`x ${korean.normalize("NFD")} y`)).toBe(`x ${TAG} y`);
  });
  it("another accent is another word", () => { expect(hideRetired(["schon gut"])("scho\u0308n gut")).toBe("scho\u0308n gut"); });
});

it("22 letters in one piece are not a long part", () => {
  expect(hideRetired(["one two three four five six seven"])("one two three four five six")).toBe("one two three four five six");
});

describe("a text that is quoted as JSON, once or more often", () => {
  const text = 'Line one: the vault door\nLine two: "the code" is violet-7\nLine three: C:\\temp\\new';
  const levels = [1, 2, 3].map((n) => { let t = text; for (let i = 0; i < n; i++) t = JSON.stringify(t).slice(1, -1); return [n, t] as const; });
  it.each(levels)("%i times", (_n, quoted) => { expect(hideRetired([text])(`a: ${quoted}!`)).toBe(`a: ${TAG}!`); });
  it.each(["use tab\nnot space", "alpha one\nbeta two\ngamma three\ndelta four\nepsilon"].flatMap((t) => [1, 2, 3, 4].map((n) => [t, n] as const)))("short lines: %j, %i times", (t, n) => {
    let quoted = t; for (let i = 0; i < n; i++) quoted = JSON.stringify(quoted).slice(1, -1);
    expect(hideRetired([t])(`a: ${quoted}!`)).toBe(`a: ${TAG}!`);
  });
  it("a letter written as its number, escaped twice", () => { expect(hideRetired(["Schl\u00fcssel f\u00fcr Z\u00fcrich"])(String.raw`a: Schl\\u00fcssel f\\u00fcr Z\\u00fcrich!`)).toBe(`a: ${TAG}!`); });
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
    list.note(["two"])(); await expect(list.read()).rejects.toThrow("down");
    expect(failed).toHaveLength(2);
    stores[1] = [];
    expect(await list.read()).toEqual({ texts: ["one"], outdated: false });
  });

  it("then the last list counts with what is new in the others; a complete read replaces it", async () => {
    const { stores, list } = setup(["one"], ["two"]);
    await list.read();
    stores[0] = "down"; stores[1] = ["three"]; list.note(["four"])();
    const during = await list.read();
    expect(during.outdated).toBe(true); expect(during.texts.sort()).toEqual(["four", "one", "three", "two"]);
    stores[1] = "down";
    expect((await list.read()).texts.sort()).toEqual(["four", "one", "three", "two"]);
    stores[0] = []; stores[1] = ["three"];
    expect(await list.read()).toEqual({ texts: ["three"], outdated: false });
  });

  it("a text stays in the list until its retire is finished, also when reads finish before", async () => {
    const { stores, list } = setup(["old"]);
    const done = list.note(["new"]), other = list.note(["new", "third"]);
    for (let i = 0; i < 2; i++) expect((await list.read()).texts.sort()).toEqual(["new", "old", "third"]);
    other();
    expect((await list.read()).texts.sort()).toEqual(["new", "old"]);
    stores[0] = ["old", "new"]; done();
    expect((await list.read()).texts.sort()).toEqual(["new", "old"]);
  });

  it("a read that began before the retire was finished does not drop its text", async () => {
    let answer!: (t: string[]) => void;
    const list = new RetiredList(() => [() => new Promise<string[]>((ok) => { answer = ok; })], () => {});
    const done = list.note(["new"]), early = list.read();
    done(); answer(["old"]);
    expect((await early).texts.sort()).toEqual(["new", "old"]);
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
