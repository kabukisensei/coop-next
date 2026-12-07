import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const runs = args.length > 0 ? [args] : [[], ["--theme", "dark"]];
for (const run of runs) {
  const { status, error } = spawnSync(process.execPath, ["dist/launch.js", "--smoke", ...run], { stdio: "inherit" });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
}
