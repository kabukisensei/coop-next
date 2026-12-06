# Loops and graphs: a design checklist for coop-next

A loop makes one unit of work correct. A graph decides which units exist, what runs in parallel, what waits, and where results go back. coop-next needs both. This page is a checklist for designing slices and review flows, not a new framework.

Each row says what exists today and where it lives, because coop-next inherits ideas from coop-agent and from the Hermes review loop, and not all of them are built in coop-next yet. Tags: **coop-next** = in this repo; **coop-agent** = exists there, to port (see `docs/INVENTORY.md` once merged); **process** = how we build and review today, not product code; **design** = written in `docs/DESIGN.md`, not built.

Reference: the "Loops and Graphs" article by hanakoxbt on X, kept as a pointer to the ideas, not as a source for any claim here.

| Idea | Exists today | Add |
|---|---|---|
| **A check must be able to fail**, and be written before the work, in a form a program can evaluate ("test suite exits 0", "every claim cites file and line", "diff touches only planned files"). Not checks: "looks good", "the model is confident", "no errors were raised". | **coop-agent:** deterministic tooling (BPA, schema compare, lineage and data-doc tools). **coop-next:** the policy kernel and its tests; BPA and the lineage/staleness check as wrapped tools (`te_bpa_check`, `lineage_impact`, `docs/DESIGN.md`). **process:** builder briefs carry program-evaluable `done_when` lines and reviews run build, tests and a secret scan first. A separate critic stage and a cite-file-and-line rule are not documented in either repo today. | Decide whether coop-next gets a critic stage; if so, require every claim to cite file and line. Write every slice's `done_when` as program-evaluable lines before building (briefs already do). Never accept "no error" as evidence. |
| **Node types**: splitter, worker (one unit, one lens, own context), code node, gate. If a step can be described without "judge, decide, assess or summarize", it is code. | **coop-next:** the policy kernel is code. **process:** reviews run deterministic checks (build, tests, secret scan) before any reviewer reads. | Keep merge, rank, dedup and before/after comparison as code nodes. Give parallel reviewers separate contexts so they do not converge on one finding. |
| **Edges are real dependencies.** If you cannot name the value that crosses, there is no edge. | **process:** slices run in sequence by habit. | Audit each "then" between steps and run independent ones in parallel. |
| **Correction edge.** A gate returns only the failed unit with: unit, verdict, reason and evidence (file:line), and a scope line ("fix this file only"). | **process:** review-fix rounds, one commit per finding. | Return the unit, never the batch. Always include the scope line so a fix cannot grow into an unreviewed multi-file diff. |
| **Attempt cap.** Three corrections per unit; after that the plan is at fault, not the unit. | None. | Cap at three, then stop and re-plan or ask. Evidence: our own slice reviews ran 6 to 10 rounds, and each later round found narrower corners; a cap of three would have forced a re-plan at round 3 (known limits written down, open design items filed as issues). |
| **Learning edge.** An accepted result returns to the splitter's brief as a derived constraint, so later work starts where this one ended. | **coop-agent:** `/share-learning` (a reviewed note, a preview, and an explicit `--approve` before anything is staged as a pull request). **design:** tiered promotion in `docs/DESIGN.md` (client learnings reviewed before promotion). | Make promotion routine: an accepted correction becomes a constraint (cross-client rule, client quirk, or dropped). Build this last. |
| **Open gates by blast radius, not confidence.** Reversible and contained opens first. Reversible but wide needs deterministic checks plus a clean run trajectory. Hard to reverse never opens, whatever the score. Evidence order: deterministic results, run trajectory, past rollback rate of the node, model self-assessment last. | **coop-next:** approval-gated writes, production never approvable from the session, the shell allowlist. **outside the repo:** the Hermes pipeline watcher is read-only by construction. **design:** hunks-only review before apply (`docs/REVIEW-BEFORE-APPLY.md` once merged). | Declare the lane per tool or action as data in the policy kernel. A closed lane is closed in code, not a very high threshold. |
| **Human on one step**, at the highest consequence and lowest reversibility. | **design:** the proposal is shown before anything is applied (review-before-apply, slice A3). | Keep approval at apply and release. No mid-graph confirmations; a human in the middle is the slowest node. |

## Build order

Gate first, then lanes, then the learning edge last. There is nothing to learn from until something is accepting results.

## Measure the path

Record how a result was reached, not only what it was. A verdict that changes nothing downstream is a report. Any failure not turned into a permanent constraint will come back.
