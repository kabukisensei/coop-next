# Loops and graphs: a design checklist for coop-next

A loop makes one unit of work correct. A graph decides which units exist, what runs in parallel, what waits, and where results go back. coop-next needs both. This page is a checklist for designing slices and review flows, not a new framework. Most rows already match the design; the last column says what to add.

Reference: the "Loops and Graphs" article by hanakoxbt on X (the ideas are useful on their own).

| Idea | Already in coop-next | Add |
|---|---|---|
| **A check must be able to fail**, and be written before the work, in a form a program can evaluate ("test suite exits 0", "every claim cites file and line", "diff touches only planned files"). Not checks: "looks good", "the model is confident", "no errors were raised". | Deterministic checks run before the critic (standards, BPA, SQL parse, lineage diff, secret scan). Critic claims must cite file and line. | Write each slice's `done_when` as program-evaluable lines before building. Never accept "no error" as evidence. |
| **Node types**: splitter, worker (one unit, one lens, own context), code node, gate. If a step can be described without "judge, decide, assess or summarize", it is code. | The policy kernel is code. Review runs deterministic checks first. | Keep merge, rank, dedup and before/after comparison as code nodes. Give parallel reviewers separate contexts so they do not converge on one finding. |
| **Edges are real dependencies.** If you cannot name the value that crosses, there is no edge. | Slices run in sequence by habit. | Audit each "then" between steps and run independent ones in parallel. |
| **Correction edge.** A gate returns only the failed unit with: unit, verdict, reason and evidence (file:line), and a scope line ("fix this file only"). | Review-fix rounds exist. | Return the unit, never the batch. Always include the scope line so a fix cannot grow into an unreviewed multi-file diff. |
| **Attempt cap.** Three corrections per unit; after that the plan is at fault, not the unit. | None explicit. | Cap at three, then stop and re-plan or ask. |
| **Learning edge.** An accepted result returns to the splitter's brief as a derived constraint, so later work starts where this one ended. | Approved-corrections file (client tier); shared standards decision rules. | Make promotion routine: an accepted correction becomes a constraint (cross-client rule, client quirk, or dropped). Build this last. |
| **Open gates by blast radius, not confidence.** Reversible and contained opens first. Reversible but wide needs deterministic checks plus a clean run trajectory. Hard to reverse never opens, whatever the score. Evidence order: deterministic results, run trajectory, past rollback rate of the node, model self-assessment last. | DEV-only, approval-gated writes; unattended jobs read-only by construction; hunks-only review before apply. | Declare the lane per tool or action as data in the policy kernel. A closed lane is closed in code, not a very high threshold. |
| **Human on one step**, at the highest consequence and lowest reversibility. | The proposal is shown before anything is applied. | Keep approval at apply and release. No mid-graph confirmations; a human in the middle is the slowest node. |

## Build order

Gate first, then lanes, then the learning edge last. There is nothing to learn from until something is accepting results.

## Measure the path

Record how a result was reached, not only what it was. A verdict that changes nothing downstream is a report. Any failure not turned into a permanent constraint will come back.
