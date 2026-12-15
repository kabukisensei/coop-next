import path from "node:path";
import { GuardedReadError, localPathProblem, MAX_CATALOG_BYTES, readGuardedText, buildCatalog, loadProjectConfig, resolveScope, saveCatalog } from "@coop/config";

export interface CatalogImportOptions {
  /** The client repository (holds `.coop/project.yml`); the snapshot goes to that client's directory. */
  repoRoot: string;
  columns: string;
  targets?: string | undefined;
  optionSets?: string | undefined;
  globalOptionSets?: string | undefined;
  source?: string | undefined;
  /** Overrides for tests: where client directories live. */
  clientBaseDir?: string | undefined;
  now?: () => Date;
}

export interface CatalogImportReport {
  file: string;
  tables: number;
  columns: number;
  lookups: number;
  optionSets: number;
}

/** Builds the client's catalog snapshot from CSV exports and writes it to the client directory. */
export async function runCatalogImport(opts: CatalogImportOptions): Promise<CatalogImportReport> {
  const read = async (input: string | undefined): Promise<string | undefined> => {
    if (input === undefined) return undefined;
    if (localPathProblem(input)) throw new GuardedReadError("CSV must be a local path");
    const file = path.resolve(input);
    // Each explicit CLI argument grants access to that export in its containing directory.
    return readGuardedText(file, [path.dirname(file)], MAX_CATALOG_BYTES);
  };
  const [columns, targets, optionSets, globalOptionSets] = await Promise.all([read(opts.columns), read(opts.targets), read(opts.optionSets), read(opts.globalOptionSets)]);
  const catalog = buildCatalog(
    { columns: columns!, targets, optionSets, globalOptionSets },
    { capturedAt: (opts.now ?? (() => new Date()))().toISOString(), ...(opts.source ? { source: opts.source } : {}) },
  );
  const scope = resolveScope({
    repoRoot: opts.repoRoot,
    project: await loadProjectConfig(opts.repoRoot),
    ...(opts.clientBaseDir ? { clientBaseDir: opts.clientBaseDir } : {}),
  });
  const file = await saveCatalog(scope.paths.clientDir, catalog);
  return {
    file,
    tables: catalog.tables.length,
    columns: catalog.tables.reduce((n, t) => n + t.columns.length, 0),
    lookups: catalog.lookups.length,
    optionSets: catalog.optionSets.length,
  };
}

const USAGE = [
  "Usage: coop catalog import --columns <columns.csv> [--targets <TargetMetadata.csv>] [--optionsets <OptionsetMetadata.csv>]",
  "                           [--global-optionsets <GlobalOptionsetMetadata.csv>] [--source <note>] [--repo <client repo>]",
].join("\n");

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`);
  return v;
}

export async function main(argv: string[]): Promise<void> {
  const [action, ...rest] = argv;
  if (action !== "import") {
    console.log(USAGE);
    process.exitCode = action === undefined || action === "--help" ? 0 : 2;
    return;
  }
  try {
    const columns = flag(rest, "--columns");
    if (!columns) throw new Error("--columns is required");
    const report = await runCatalogImport({
      repoRoot: path.resolve(flag(rest, "--repo") ?? process.cwd()),
      columns,
      targets: flag(rest, "--targets"),
      optionSets: flag(rest, "--optionsets"),
      globalOptionSets: flag(rest, "--global-optionsets"),
      source: flag(rest, "--source"),
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(`coop catalog: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
