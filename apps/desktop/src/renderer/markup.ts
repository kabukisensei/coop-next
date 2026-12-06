/** Markdown-lite: code spans and fenced blocks, nothing else. Every other character stays text. */
export type Block =
  | { kind: "text"; spans: { code: boolean; text: string }[] }
  | { kind: "fence"; lang: string; code: string };

const FENCE = /^\s*```(.*)$/;

function spans(text: string): { code: boolean; text: string }[] {
  const out: { code: boolean; text: string }[] = [];
  let last = 0;
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    if (m.index > last) out.push({ code: false, text: text.slice(last, m.index) });
    out.push({ code: true, text: m[1]! });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ code: false, text: text.slice(last) });
  return out;
}

/**
 * Splits model text into text blocks (with inline code spans) and fenced code blocks. An unclosed
 * fence runs to the end (a streaming answer). The result is data: the view turns it into text nodes.
 */
export function parseMarkdownLite(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.split("\n");
  let prose: string[] = [];
  const flush = () => {
    if (prose.length > 0) blocks.push({ kind: "text", spans: spans(prose.join("\n")) });
    prose = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE.exec(lines[i]!);
    if (!open) {
      prose.push(lines[i]!);
      continue;
    }
    flush();
    const code: string[] = [];
    for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]!); i++) code.push(lines[i]!);
    blocks.push({ kind: "fence", lang: open[1]!.trim().replace(/[^A-Za-z0-9+#.-]/g, "").slice(0, 20), code: code.join("\n") });
  }
  flush();
  return blocks;
}
