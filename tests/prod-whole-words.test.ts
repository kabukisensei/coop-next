import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { resolveScope } from "../packages/config/src/index.ts";
import { classifyShellCommand, matchesProductionTarget, productionDestinationsIn } from "../packages/policy/src/index.ts";

function scopeWith(environments: Record<string, { workspace: string; tier: "nonprod" | "production" }>, production_targets: string[] = []) {
  return resolveScope({
    repoRoot: path.resolve("/tmp/acme-repo"), clientBaseDir: path.resolve("/tmp/coop-clients"),
    project: {
      schema_version: 1, client_id: "acme", repositories: [],
      fabric: { environments },
      guardrails: { production_targets },
    },
  });
}

const zwsp = String.fromCodePoint(0x200b);

test("an environment key prod no longer matches words that only contain it", () => {
  const scope = scopeWith({ dev: { workspace: "Acme-Dev", tier: "nonprod" }, prod: { workspace: "Acme-Live", tier: "production" } });
  for (const fine of [
    "select * from dbo.products", "git log --grep reproduce", "echo prodigy", "deploy to nonprod",
    "cat docs/productivity.md", "Acme-Dev",
  ]) {
    assert.equal(matchesProductionTarget(fine, scope), undefined, fine);
    assert.deepEqual(productionDestinationsIn([fine], scope), [], fine);
  }
});

test("prod and production still match as whole words, with _, camelCase, digits and unseen characters as boundaries", () => {
  const scope = scopeWith({ prod: { workspace: "Acme-Live", tier: "production" } });
  for (const named of [
    "deploy prod", "deploy PROD-01", "use acme_prod", "open AcmeProd", "prod01", "sales.prod.db",
    "reports/prod/daily.sql", `p${zwsp}rod`, "ProdSales",
  ]) {
    assert.equal(matchesProductionTarget(named, scope), "prod", named);
    assert.deepEqual(productionDestinationsIn([named], scope), ["prod"], named);
  }
  assert.equal(matchesProductionTarget("go-live on Acme Live", scope), "Acme-Live", "a workspace is matched whatever separates its words");
});

test("with no configured targets the words prod and production are still read as production", () => {
  const scope = scopeWith({ dev: { workspace: "Acme-Dev", tier: "nonprod" } });
  for (const named of ["az deploy --env prod", "acme_production", "AcmeProd", "prod2"]) {
    assert.equal(matchesProductionTarget(named, scope), "production", named);
  }
  for (const fine of ["products", "reproduce", "productivity", "nonprod"]) {
    assert.equal(matchesProductionTarget(fine, scope), undefined, fine);
  }
});

test("a configured target is matched only as whole words", () => {
  const scope = scopeWith({}, ["Acme-West", "Acme-East", "east"]);
  assert.equal(matchesProductionTarget("Acme-Westfield", scope), undefined);
  assert.equal(matchesProductionTarget("northeast", scope), undefined);
  assert.equal(matchesProductionTarget("acme west", scope), "Acme-West");
  // An occurrence inside a longer destination still counts as the longer one.
  assert.deepEqual(productionDestinationsIn(["deploy Acme-East"], scope), ["Acme-East"]);
  assert.deepEqual(productionDestinationsIn(["deploy east and Acme-West"], scope).sort(), ["Acme-West", "east"]);
});

test("a target with no letters or digits is still found as written", () => {
  const scope = scopeWith({}, ["::"]);
  assert.equal(matchesProductionTarget("a::b", scope), "::");
  assert.deepEqual(productionDestinationsIn(["a::b"], scope), ["::"]);
});

test("a destructive command on a products table is no longer a production change", () => {
  const scope = scopeWith({ prod: { workspace: "Acme-Live", tier: "production" } });
  const fine = classifyShellCommand("rm -rf build/products", scope);
  assert.equal(fine.environment, "nonprod");
  const named = classifyShellCommand("rm -rf build/prod", scope);
  assert.equal(named.environment, "production");
  assert.equal(named.effectiveCapability, "prod_mutation");
});

test("word boundaries in a target or a text do not have to agree: camelCase and one-case names match both ways", () => {
  const camel = scopeWith({}, ["AcmeProd"]);
  for (const named of ["acmeprod", "ACMEPROD", "AcmeProd", "acme-prod", "use acme_prod_sales"]) {
    assert.equal(matchesProductionTarget(named, camel), "AcmeProd", named);
    assert.deepEqual(productionDestinationsIn([named], camel), ["AcmeProd"], named);
  }
  const flat = scopeWith({}, ["acmeprod"]);
  for (const named of ["AcmeProd", "Acme-Prod", "acmeprod"]) {
    assert.equal(matchesProductionTarget(named, flat), "acmeprod", named);
  }
  for (const fine of ["acmeproducts", "AcmeProducts", "acmeprods"]) {
    assert.equal(matchesProductionTarget(fine, camel), undefined, fine);
    assert.equal(matchesProductionTarget(fine, flat), undefined, fine);
  }
});

test("matchesProductionTarget and productionDestinationsIn name the same winner whatever the configured order", () => {
  for (const targets of [["east", "Acme-East"], ["Acme-East", "east"]]) {
    const scope = scopeWith({}, targets);
    for (const text of ["deploy Acme-East", "acmeeast", "AcmeEast now"]) {
      assert.equal(matchesProductionTarget(text, scope), "Acme-East", `${targets.join(",")}: ${text}`);
      assert.deepEqual(productionDestinationsIn([text], scope), ["Acme-East"], `${targets.join(",")}: ${text}`);
    }
  }
  for (const targets of [["Acme-East", "Acme-West"], ["Acme-West", "Acme-East"]]) {
    const scope = scopeWith({}, targets);
    const text = "copy Acme-West to Acme-East";
    const named = productionDestinationsIn([text], scope);
    assert.deepEqual(named, ["Acme-West", "Acme-East"], "in order of first occurrence");
    assert.equal(matchesProductionTarget(text, scope), named[0]);
  }
});
