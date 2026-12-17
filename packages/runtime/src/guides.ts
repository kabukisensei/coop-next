/**
 * Modeling guides: the step-by-step ways of working a person starts by typing a command at the start
 * of a message (`/new-fact the open sales lines by site`). The command is replaced, for the model
 * only, by the guide's text followed by the person's own words; the transcript shows what they typed.
 * Each guide defers to the team's standards for names and layers, and each builds from a spec the
 * person approved (`propose_spec`).
 */

export interface ModelingGuide {
  command: string;
  title: string;
  /** One line for autocomplete and help. */
  summary: string;
  text: string;
}

const SPEC_STEP =
  "Propose the spec with `propose_spec`: fix every error it reports, then show the person the plan it returns and wait for their approval (`ask_user`, kind decision). Do not write or stage a file for it before they approve.";

const BUILD_RULES =
  "Build exactly the approved spec. If the work shows the spec is wrong (a column that is not there, a key that is not unique), stop, propose the changed spec and get it approved again; do not build a different thing quietly.";

export const MODELING_GUIDES: readonly ModelingGuide[] = [
  {
    command: "/spec",
    title: "Spec first",
    summary: "Write down what you will build, get it approved, then build it.",
    text: [
      "Work spec-first on the request below.",
      "1. Look before you design: read the standards that apply (`standards_lookup`), the source tables and columns (`catalog_describe`), and what already exists in the repository that does part of this. If an existing object already covers it, say so before making a second one.",
      "2. Settle what you can from the repository, the catalog and the standards. Ask the person only what is theirs to decide or what nothing you can read settles, and list everything else as an assumption.",
      `3. ${SPEC_STEP}`,
      `4. ${BUILD_RULES}`,
      "5. Check your work: `catalog_check_sql` on every SQL file, the review card's checks on the staged change set, and the spec's own test plan. Hand back what passed, what did not, and the test queries the person runs.",
    ].join("\n"),
  },
  {
    command: "/new-dimension",
    title: "New gold dimension",
    summary: "A new gold dimension from source tables, spec first.",
    text: [
      "Help the person build a new gold dimension for the request below.",
      "1. Settle the business entity, its business key, the source tables, the attributes people filter and group by, how unknown or missing members are handled, and whether history is kept. Take what you can from the request, the repository, the catalog and the standards; ask only what nothing settles.",
      "2. Look first: `standards_lookup` for the gold dimension, view and naming standards; `catalog_describe` for every source table; the repository for a dimension that already covers this entity. Use the join map's keys for every join between source tables, the company column included where the source has one.",
      `3. ${SPEC_STEP} The spec gives kind dimension, the object and file the standards name, the grain (one row per what), the business key, every output column with its source column, the joins as column pairs, and a test that proves the key is unique.`,
      `4. ${BUILD_RULES} Follow the standards for schema, names, explicit column aliases and the shape of the load.`,
      "5. Check it with `catalog_check_sql`, read the review card's checks, and give the person the uniqueness test and one or two row counts to compare with the source. Then name the facts that should reference this dimension.",
    ].join("\n"),
  },
  {
    command: "/new-fact",
    title: "New gold fact",
    summary: "A new gold fact at a stated grain, spec first.",
    text: [
      "Help the person build a new gold fact for the request below.",
      "1. Settle the business process and the grain (one row per what), the measures it carries and how each adds up (fully, across some dimensions only, or not at all), the dimensions it references, the source tables and the date that places each row. Take what you can from the request, the repository, the catalog and the standards; ask only what nothing settles.",
      "2. Look first: `standards_lookup` for the gold fact, view and naming standards; `catalog_describe` for every source table; the repository for the dimensions the fact references and how their keys are built. Use the join map's keys for every join, the full composite key and the company column included.",
      `3. ${SPEC_STEP} The spec gives kind fact, the object and file the standards name, the grain, every output column (keys to dimensions, measures, degenerate attributes) with its source column, the joins as column pairs, the edge cases (late or missing dimension members, reversals, zero quantities) and the test plan.`,
      `4. ${BUILD_RULES} Build each dimension key the way the dimension builds it, so the two match.`,
      "5. Check it with `catalog_check_sql`, read the review card's checks, and give the person test queries that prove the grain (no duplicates at it) and that totals match the source for one period.",
    ].join("\n"),
  },
  {
    command: "/dax-measure",
    title: "DAX measure",
    summary: "Add or fix a DAX measure in a semantic model, spec first.",
    text: [
      "Help the person add or fix a DAX measure for the request below.",
      "1. Settle the model, the measure's name, the business question it answers, and how it should behave in totals and under a date filter. Take what you can from the request, the model's files and the standards; ask only what nothing settles.",
      "2. Look first: `standards_lookup` for the DAX and measure metadata standards; the model's tables, relationships and the measures this one can build on.",
      `3. ${SPEC_STEP} The spec gives kind measure, the home table as the object, the model file it goes in, each measure with its expression, format string and display folder, the edge cases (blank periods, division by zero, totals) and two or three values the person checks in Power BI Desktop.`,
      `4. ${BUILD_RULES} Explain each filter and iterator in plain words.`,
      "5. Read the review card's checks (the best-practice analyzer where it is set up) and give the person the values to check.",
    ].join("\n"),
  },
];

const BY_COMMAND = new Map(MODELING_GUIDES.map((g) => [g.command, g]));

/** The guide commands, for autocomplete. */
export const GUIDE_COMMANDS: readonly string[] = MODELING_GUIDES.map((g) => g.command);

/**
 * The text the model gets for a person's message: a message that starts with a guide's command
 * becomes the guide followed by the person's words. Any other message is returned as is.
 */
export function expandGuideCommand(text: string): { text: string; guide?: ModelingGuide } {
  const match = /^\s*(\/[a-z][\w-]*)(?=\s|$)/i.exec(text);
  const guide = match ? BY_COMMAND.get(match[1]!.toLowerCase()) : undefined;
  if (!guide) return { text };
  const rest = text.slice(match![0].length).trim();
  return {
    guide,
    text: [
      `[${guide.command}: ${guide.title}]`,
      guide.text,
      "",
      rest ? `The person's request:\n${rest}` : "The person gave no details yet. Ask what the first step needs.",
    ].join("\n"),
  };
}
