import path from "node:path";
import { parseArgs, UsageError } from "./args.ts";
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

const IMPORT_VALUES = ["--columns", "--targets", "--optionsets", "--global-optionsets", "--source", "--repo"] as const;

export async function main(argv: string[]): Promise<void> {
  const [action, ...rest] = argv;
  if (action === undefined || action === "--help" || action === "-h") {
    console.log(USAGE);
    return;
  }
  if (action !== "import") {
    console.error(`coop catalog: unknown action ${JSON.stringify(action)}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  let values: Map<string, string>;
  try {
    const args = parseArgs(rest, { values: IMPORT_VALUES });
    if (args.help) {
      console.log(USAGE);
      return;
    }
    if (!args.values.has("--columns")) throw new UsageError("--columns is required");
    values = args.values;
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`coop catalog: ${error.message}; nothing was imported.\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  try {
    const report = await runCatalogImport({
      repoRoot: path.resolve(values.get("--repo") ?? process.cwd()),
      columns: values.get("--columns")!,
      targets: values.get("--targets"),
      optionSets: values.get("--optionsets"),
      globalOptionSets: values.get("--global-optionsets"),
      source: values.get("--source"),
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(`coop catalog: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
