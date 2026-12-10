import fs from "node:fs/promises";
import path from "node:path";

export const DEMO_CHANGE_PROMPT = "demo changes";

const measure = "table Sales\r\n\tmeasure 'Net Sales' = SUM(Sales[Gross])\r\n\t\tformatString: #,0.00\r\n";
const sql = [
  "CREATE VIEW reporting.sales_activity AS",
  "SELECT",
  "    o.order_id,",
  "    o.customer_id,",
  "    o.order_date,",
  "    o.subtotal,",
  "    o.discount,",
  "    o.currency,",
  "    o.region,",
  "    o.channel,",
  "    o.status,",
  "    c.customer_segment",
  "FROM orders AS o",
  "JOIN customers AS c ON c.customer_id = o.customer_id",
  "WHERE o.status <> 'cancelled';",
  "",
].join("\n");

// The fixtures are text examples. Real TMDL and SQL source paths require an installed lineage CLI.
export const DEMO_CHANGES = [
  { path: "docs/Sales.tmdl.txt", before: measure, after: measure.replace("SUM(Sales[Gross])", "SUM(Sales[Net])") },
  { path: "docs/net-sales.md", before: null, after: "# Net sales\n\nUse net sales after discounts in the reporting view.\n" },
  { path: "docs/sales_activity.sql.txt", before: sql, after: "\uFEFF" + sql
    .replace("CREATE VIEW", "CREATE OR ALTER VIEW")
    .replace("WHERE o.status <> 'cancelled';", "WHERE o.status = 'completed';\n-- Export marker: sales\u200Bactivity")
    + `-- Regional dashboard filter examples: ${"north, south, east, west, ".repeat(57)}all\n` },
] as const;

export async function seedDemoChanges(repoRoot: string): Promise<void> {
  await fs.mkdir(path.join(repoRoot, "docs"), { recursive: true });
  for (const file of DEMO_CHANGES) {
    if (file.before !== null) await fs.writeFile(path.join(repoRoot, file.path), file.before);
  }
}

export async function makeDemoRepo(tmp: string): Promise<string> {
  const repoRoot = path.join(tmp, "review-demo");
  await fs.mkdir(path.join(repoRoot, ".coop"), { recursive: true });
  await fs.writeFile(path.join(repoRoot, ".coop", "project.yml"), [
    "schema_version: 1",
    "client_id: review-demo",
    "repositories: []",
    "fabric:",
    "  environments:",
    "    demo: { workspace: Review-Demo, tier: nonprod }",
    "",
  ].join("\n"));
  await seedDemoChanges(repoRoot);
  return repoRoot;
}
