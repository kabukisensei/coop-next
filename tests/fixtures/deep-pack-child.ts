/**
 * Child process for the deep-pack test in tests/desktop-host.test.ts (fix round 2, finding 3). The
 * parent starts it with a small V8 heap (`--max-old-space-size`), so the heap limit is the memory
 * budget: a pack gate that copies the path for every element runs out of memory and this process
 * dies; one that keeps memory in proportion to the document finishes and prints one JSON line.
 *
 *   node --max-old-space-size=256 --experimental-strip-types deep-pack-child.ts <workDir>
 *
 * Three documents, each with 120,000 numbers in its innermost list:
 *   - `yaml`: a pack file under 256 KiB, nested 400 lists deep, read by the daemon's own loader;
 *   - `js`: the same shape 1,500 deep, built directly (as a parser with a deeper stack would give);
 *   - `shallow`: 30 deep, inside the depth cap, which must pass.
 */
import fs from "node:fs/promises";
import path from "node:path";

import { loadProjectPack, MAX_PROJECT_FILE_BYTES, ProjectConfigError } from "../../packages/config/src/index.ts";
import { inspectPackDocument } from "../../apps/desktop/src/main/pack-gate.ts";

const workDir = process.argv[2]!;
const ITEMS = 120_000;

function nested(depth: number): unknown {
  let value: unknown = new Array(ITEMS).fill(0);
  for (let i = 1; i < depth; i++) value = [value];
  return { schema_version: 1, client_id: "acme", x: value };
}

const started = Date.now();
const text = `schema_version: 1\nclient_id: acme\nx: ${"[".repeat(400)}${"0,".repeat(ITEMS - 1)}0${"]".repeat(400)}\n`;
if (Buffer.byteLength(text) > MAX_PROJECT_FILE_BYTES) throw new Error("the pack is over the loader's size cap");
await fs.mkdir(path.join(workDir, ".coop"), { recursive: true });
await fs.writeFile(path.join(workDir, ".coop", "project.yml"), text, "utf8");
let yaml: string | undefined;
try {
  yaml = inspectPackDocument((await loadProjectPack(workDir)).document);
} catch (error) {
  // A parser that runs out of stack refuses the file itself: also bounded, and also a refusal.
  if (!(error instanceof ProjectConfigError)) throw error;
  yaml = error.message;
}
const js = inspectPackDocument(nested(1_500));
const shallow = inspectPackDocument(nested(30));
console.log(JSON.stringify({ bytes: Buffer.byteLength(text), yaml, js, shallow, ms: Date.now() - started }));
