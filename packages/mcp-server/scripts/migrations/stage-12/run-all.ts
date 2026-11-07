#!/usr/bin/env node
// Stage #12 orchestrator — just delegates to migrate-memory_links.

import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const dryRun = process.argv.includes("--dry-run");

const args = [join(__dirname, "migrate-memory_links.ts")];
if (dryRun) args.push("--dry-run");

const child = spawn("npx", ["tsx", ...args], { stdio: "inherit" });
child.on("close", (code) => process.exit(code ?? 1));
