// The server must exit when its stdio MCP client disconnects (stdin pipe EOF),
// and must keep running with stdin = /dev/null (the compose stack, HTTP bridge only).

import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { openSync, closeSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { exitWhenClientDisconnects, stdinIsClientPipe } from "../src/stdio-lifetime.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("stdio client lifetime", () => {
  it("exits 0 once when a piped client closes stdin", () => {
    const stdin = new EventEmitter() as unknown as NodeJS.ReadableStream;
    const codes: number[] = [];
    expect(exitWhenClientDisconnects(stdin, (c) => codes.push(c), true)).toBe(true);
    (stdin as unknown as EventEmitter).emit("end");
    (stdin as unknown as EventEmitter).emit("close");
    expect(codes).toEqual([0]);
  });

  it("does not arm on a non-pipe stdin (compose: /dev/null)", () => {
    const stdin = new EventEmitter() as unknown as NodeJS.ReadableStream;
    const codes: number[] = [];
    expect(exitWhenClientDisconnects(stdin, (c) => codes.push(c), false)).toBe(false);
    (stdin as unknown as EventEmitter).emit("end");
    expect(codes).toEqual([]);
  });

  it("/dev/null is not a client pipe", () => {
    const fd = openSync("/dev/null", "r");
    try {
      expect(stdinIsClientPipe(fd)).toBe(false);
    } finally {
      closeSync(fd);
    }
  });

  it("main() arms it right after connecting the stdio transport (after warm-up and the running log)", () => {
    const src = readFileSync(join(__dirname, "..", "src", "index.ts"), "utf8");
    const lines = src.split("\n");
    const connectAt = lines.findIndex((l) => l.trim() === "await server.connect(transport);");
    expect(connectAt).toBeGreaterThan(0);
    expect(lines[connectAt + 3].trim()).toMatch(/^exitWhenClientDisconnects\(\);/);
    expect(src.match(/exitWhenClientDisconnects\(\)/g)).toHaveLength(1);
  });
});
