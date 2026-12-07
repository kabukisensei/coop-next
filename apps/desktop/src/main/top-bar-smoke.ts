import type { BrowserWindow } from "electron";

const widths = [760, 800, 900, 960, 1000, 1100, 1143, 1180, 1181, 1200, 1246, 1247, 1280, 1440];
const longModel = "claude-sonnet-4-5-20250929-thinking-preview · high";
const fallbackNote = "Your selected model is unavailable. This session is running on the default model.";
const accountName = "Account".repeat(8) + "Name";

type AuthPhase = "signed-out" | "signing-in" | "signed-in";
interface Stress {
  name: string;
  model?: string;
  note?: string;
  account?: string;
}

// Runs in the page against real auth DOM. Only the stress labels and theme selection are temporary.
async function checkCells(themes: string[], states: Stress[], width: number, compact?: number) {
  const top = document.querySelector<HTMLElement>(".top")!;
  const theme = document.querySelector<HTMLButtonElement>("#theme")!;
  const model = document.querySelector<HTMLButtonElement>("#model")!;
  const note = document.querySelector<HTMLElement>(".mnote")!;
  const label = top.querySelector<HTMLElement>("[data-signed-in]");
  const button = top.querySelector<HTMLButtonElement>(".auth .btn")!;
  const code = top.querySelector<HTMLElement>("[data-user-code]")?.parentElement;
  const signing = top.querySelector<HTMLElement>(".auth > .y");
  const root = document.documentElement;
  const initialTheme = root.dataset.theme!;
  const initialThemeText = theme.textContent;
  const saved = [model, note, ...(label ? [label] : [])].map((el) => ({
    el, text: el.textContent!, title: el.getAttribute("title"),
  }));
  const setText = (el: HTMLElement, value: string) => {
    const old = el.textContent!;
    // Keep an app-provided full-text tooltip in sync with its synthetic label.
    if (el.title.startsWith(old) && el.hasAttribute("title")) el.title = value;
    el.textContent = value;
  };
  const restoreText = () => {
    for (const { el, text, title } of saved) {
      if (el.textContent !== text) el.textContent = text;
      if (title === null) el.removeAttribute("title");
      else el.title = title;
    }
  };
  const rect = (el: Element) => el.getBoundingClientRect();
  const style = (el: Element) => getComputedStyle(el);
  const row = (el: HTMLElement) => [el.clientWidth, el.scrollWidth, rect(el).right].join("/");
  const modelStyle = style(model);
  const font = document.createElement("canvas").getContext("2d")!;
  font.font = `${modelStyle.fontSize} ${modelStyle.fontFamily}`;
  const modelFloor = 12 * font.measureText("0").width
    + [modelStyle.paddingLeft, modelStyle.paddingRight, modelStyle.borderLeftWidth, modelStyle.borderRightWidth]
      .reduce((sum, value) => sum + parseFloat(value), 0);
  const protectedItem = (el: HTMLElement) => {
    const box = rect(el);
    return style(el).flexShrink === "0" && style(el).overflow === "visible" &&
      box.width > 0 && box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth;
  };

  try {
    for (const id of themes) {
      root.dataset.theme = id;
      theme.textContent = "theme: " + id;
      for (const state of states) {
        const cell = `${width} px / ${state.name} / ${id}`;
        restoreText();
        if (state.model) setText(model, state.model);
        if (state.note) setText(note, state.note);
        if (state.account && label) setText(label, `● signed in as ${state.account}`);
        // Let the renderer's mutation observer fit this fixture before measuring it.
        await Promise.resolve();

        if (innerWidth !== width) return `${cell}: viewport is ${innerWidth} px`;
        if (compact !== undefined) {
          const hidden = width <= compact;
          for (const el of Array.from(top.querySelectorAll(".tab.off, #session"))) {
            if ((style(el).display === "none") !== hidden) {
              return `${cell}: inactive tabs and session must hide at the measured ${compact} px breakpoint`;
            }
          }
        }
        if (top.scrollWidth > top.clientWidth) return `${cell}: top bar scrolls (${top.scrollWidth} > ${top.clientWidth})`;
        if (!protectedItem(theme) || !protectedItem(theme.parentElement!)) return `${cell}: theme chip or wrapper shrinks or clips (${row(theme)})`;
        if (!protectedItem(button) || rect(button).right > rect(theme).left) return `${cell}: auth button shrinks, clips or overlaps the theme chip (${row(button)})`;
        if (state.name === "signing-in" && (!code || !signing || !protectedItem(code) || !protectedItem(signing))) {
          return `${cell}: device code or signing-in label shrinks or clips (${code ? row(code) : "missing code"})`;
        }

        const modelClipped = model.scrollWidth > model.clientWidth;
        const labelClipped = label !== null && label.scrollWidth > label.clientWidth;
        if (rect(model).width < modelFloor - 1) return `${cell}: the model fell below its 12ch floor`;
        if (label && style(label).display !== "none") {
          const prefix = document.createRange();
          prefix.setStart(label.firstChild!, 0);
          // Leave a character cell for Chromium's ellipsis when checking the visible prefix.
          prefix.setEnd(label.firstChild!, labelClipped ? 9 : 8);
          const text = prefix.getBoundingClientRect();
          const box = rect(label);
          const signInVisible = text.width > 0 && text.left >= 0 && text.right <= Math.min(box.right, innerWidth);
          if (!signInVisible) return `${cell}: fewer than eight signed-in characters fit (${row(label)})`;
        }
        for (const el of [model, note, ...(label ? [label] : []), ...Array.from(top.querySelectorAll<HTMLElement>(".chips .chip"))]) {
          const hidden = style(el).display === "none";
          if (hidden && !el.textContent) continue;
          const client = el.closest(".chips");
          const clipped = hidden || el.scrollWidth > el.clientWidth || (client && rect(el).right > rect(client).right);
          const hasFullTitle = el === label ? el.title.startsWith(el.textContent!) : el.title === el.textContent;
          if (clipped && (!el.title || !hasFullTitle)) {
            return `${cell}: clipped text has no full title (${el.textContent})`;
          }
          if (clipped && !hidden && style(el).textOverflow !== "ellipsis") {
            return `${cell}: clipped text has no ellipsis (${el.textContent})`;
          }
        }
        if (modelClipped && rect(note).width > 0) {
          return `${cell}: the model shrank before the note reached zero`;
        }
        if (labelClipped && (rect(note).width > 0 || rect(model).width > modelFloor + 1)) {
          return `${cell}: the account label shrank before the note and model reached their floors`;
        }
      }
    }
    return null;
  } finally {
    restoreText();
    root.dataset.theme = initialTheme;
    theme.textContent = initialThemeText;
  }
}

function measureFullBar() {
  const bar = document.querySelector<HTMLElement>(".top")!;
  const theme = document.querySelector<HTMLButtonElement>("#theme")!;
  const root = document.documentElement;
  const originalTheme = root.dataset.theme!;
  const originalText = theme.textContent;
  try {
    bar.style.width = "max-content";
    return Math.max(...["light", "dark", "system", "tokyo-night"].map((id) => {
      root.dataset.theme = id;
      theme.textContent = "theme: " + id;
      return bar.getBoundingClientRect().width;
    }));
  } finally {
    bar.style.removeProperty("width");
    root.dataset.theme = originalTheme;
    theme.textContent = originalText;
  }
}

type Page = <T>(script: string) => Promise<T>;
type Wait = (what: string, script: string) => Promise<void>;

export function topBarSmoke(win: BrowserWindow, js: Page, until: Wait) {
  const [width] = win.getSize() as [number, number];
  const [contentWidth, contentHeight] = win.getContentSize() as [number, number];
  const [minWidth] = win.getMinimumSize() as [number, number];
  const minContentWidth = minWidth - (width - contentWidth);
  const sweep = [...new Set([minContentWidth, ...widths].filter((item) => item >= minContentWidth))];

  const resize = async (next: number) => {
    win.setContentSize(next, contentHeight);
    await until(`the ${next} px layout`, `innerWidth === ${next}`);
  };

  return {
    minContentWidth,
    contentWidth: contentWidth,
    resize,
    async sweep(phase: AuthPhase) {
      const states: Stress[] = phase === "signed-in" ? [
        { name: "signed-in default" },
        { name: "signed-in long model", model: longModel },
        { name: "signed-in note", note: fallbackNote },
        { name: "signed-in long model, note and account", model: longModel, note: fallbackNote, account: accountName },
      ] : [{ name: phase }];
      await js("document.fonts.ready.then(() => true)");
      let compact: number | undefined;
      if (phase === "signed-in") {
        await resize(1440);
        const full = await js<number>(`(${measureFullBar})()`);
        compact = Math.floor(full) + 1;
        console.log(`smoke: full signed-in top bar ${full.toFixed(2)} px including padding; compact at ${compact} px`);
      }

      let cells = 0;
      for (const [index, width] of sweep.entries()) {
        await resize(width);
        if (index === 0 && win.getSize()[0] !== minWidth) {
          throw new Error(`${width} px / ${phase} / light: native width ${win.getSize()[0]} px differs from the minimum ${minWidth} px`);
        }
        const themes = width === minContentWidth || width === 1100 || width === sweep.at(-1)
          ? ["light", "tokyo-night", "system", "dark"] : ["light", "tokyo-night"];
        const failure = await js<string | null>(
          `(${checkCells})(${JSON.stringify(themes)}, ${JSON.stringify(states)}, ${width}, ${compact})`,
        );
        if (failure) throw new Error(failure);
        cells += themes.length * states.length;
      }
      await resize(contentWidth);
      return cells;
    },
  };
}
