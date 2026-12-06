// Reads the Electron fuses back from a packaged build and exits 1 unless each required one is as
// required (fuses.ts). Takes the package folder: the one holding PACKAGE.json, staged or unpacked.
//
//   node --experimental-strip-types scripts/check-fuses.ts <package folder>
import fs from "node:fs";
import path from "node:path";
import { packageFuseProblems } from "./fuses.ts";

const root = process.argv[2] ? path.resolve(process.argv[2]) : "";
if (!root || !fs.existsSync(path.join(root, "PACKAGE.json"))) {
  console.error("check-fuses: give the package folder (apps/desktop/out/coop-next-desktop-<version>-<os>-<arch>)");
  process.exit(2);
}
const { wire, problems } = await packageFuseProblems(root);
console.log(`check-fuses: ${wire}`);
for (const p of problems) console.error(`check-fuses: FAILED: ${p}`);
if (problems.length > 0) process.exit(1);
console.log("check-fuses: ok");
