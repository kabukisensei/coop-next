import type { BrowserWindow } from "electron";

const widths = [760, 761, 799, 800, 801, 805, 809, 810, 811, 900, 960, 1000, 1100, 1143, 1180, 1181, 1199, 1200,
  1202, 1204, 1219, 1220, 1245, 1246, 1247, 1248, 1280, 1440];
/**
 * Every width within this many px of a measured tier change (a cell turning loose, tight or compact) is
 * swept one by one. The changes are found by bisecting the coarse widths above, per phase, so the dense
 * sweep sits where that phase's layout really changes, whatever the platform's fonts make it.
 */
const DENSE_REACH = 25;
/** From this width up (as when the dense sweep was a fixed 1150-1260 px), compact must never return at a wider width. */
const STEADY_FROM = 1150;
const themes = ["light", "tokyo-night", "system", "dark"];
const longModel = "claude-sonnet-4-5-20250929-thinking-preview · high";
const fallbackNote = "Your selected model is unavailable. This session is running on the default model.";
const accountName = "Account".repeat(24) + "Name";

type AuthPhase = "first-run" | "refused" | "signed-out" | "signing-in" | "signed-in";
interface Stress {
  name: string;
  model?: string;
  note?: string;
  account?: string;
  floorStress?: true;
}
interface FullWidth {
  state: string;
  theme: string;
  font: string;
  width: number;
}

// Runs in the page against real auth DOM. Theme, font and stress labels are temporary.
async function checkCells(themes: string[], states: Stress[], width: number, minimum: boolean, measure: boolean) {
  const top = document.querySelector<HTMLElement>(".top")!;
  const theme = document.querySelector<HTMLButtonElement>("#theme")!;
  const model = document.querySelector<HTMLButtonElement>("#model")!;
  const note = document.querySelector<HTMLElement>(".mnote")!;
  const auth = document.querySelector<HTMLElement>("#auth")!;
  const client = document.querySelector<HTMLElement>("#client")!;
  const brand = top.querySelector<HTMLElement>(".brand")!;
  const realLabel = auth.querySelector<HTMLElement>("[data-signed-in]");
  const button = auth.querySelector<HTMLButtonElement>(".btn")!;
  const code = auth.querySelector<HTMLElement>("[data-user-code]")?.parentElement;
  const signing = auth.querySelector<HTMLElement>(".y");
  const root = document.documentElement;
  const initialTheme = root.dataset.theme!;
  const initialThemeText = theme.textContent;
  const initialFont = root.style.getPropertyValue("--mono");
  const saved = [model, note, ...(realLabel ? [realLabel] : [])].map((el) => ({
    el, text: el.textContent!, title: el.getAttribute("title"),
  }));
  const syntheticLabel = document.createElement("span");
  syntheticLabel.className = "dim";
  syntheticLabel.dataset.signedIn = "";
  const setText = (el: HTMLElement, value: string) => {
    const old = el.textContent!;
    // Keep an app-provided full-text tooltip in sync with its synthetic label.
    if (el.title.startsWith(old) && el.hasAttribute("title")) el.title = value + el.title.slice(old.length);
    el.textContent = value;
  };
  const restore = () => {
    syntheticLabel.remove();
    brand.style.removeProperty("display");
    button.style.removeProperty("min-width");
    for (const { el, text, title } of saved) {
      if (el.textContent !== text) el.textContent = text;
      if (title === null) el.removeAttribute("title");
      else el.title = title;
    }
  };
  const rect = (el: Element) => el.getBoundingClientRect();
  const style = (el: Element) => getComputedStyle(el);
  const row = (el: HTMLElement) => [el.clientWidth, el.scrollWidth, rect(el).right].join("/");
  const canvas = document.createElement("canvas").getContext("2d")!;
  const ch = (el: HTMLElement) => {
    const css = style(el);
    canvas.font = `${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
    return canvas.measureText("0").width;
  };
  const protectedItem = (el: HTMLElement) => {
    const box = rect(el);
    return style(el).flexShrink === "0" && style(el).overflow === "visible" &&
      box.width > 0 && box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth;
  };
  const overlap = (parent: HTMLElement) => {
    const boxes = Array.from(parent.children, rect).filter((box) => box.width > 0);
    return boxes.some((box, i) => i > 0 && box.left < boxes[i - 1]!.right);
  };
  const fullWidths: FullWidth[] = [];
  const fit = async () => { await Promise.resolve(); };
  const compactCells: string[] = [];
  /** Cells drawn tight or compact at this width (not the full row). */
  const shrunkCells: string[] = [];
  const result = (failure: string | null) => ({ failure, fullWidths, compactCells, shrunkCells });
  const setFont = (mode: string) => {
    if (mode === "fallback") root.style.setProperty("--mono", '"DejaVu Sans Mono", monospace');
    else if (initialFont) root.style.setProperty("--mono", initialFont);
    else root.style.removeProperty("--mono");
  };

  try {
    for (const font of ["page", "fallback"]) {
      setFont(font);
      const modelStyle = style(model);
      const modelFloor = 12 * ch(model)
        + [modelStyle.paddingLeft, modelStyle.paddingRight, modelStyle.borderLeftWidth, modelStyle.borderRightWidth]
          .reduce((sum, value) => sum + parseFloat(value), 0);
      for (const id of themes) {
        root.dataset.theme = id;
        theme.textContent = "theme: " + id;
        for (const state of states) {
          const cell = `${width} px / ${state.name} / ${id} / ${font}`;
          restore();
          if (state.model) setText(model, state.model);
          if (state.note) setText(note, state.note);
          const label = realLabel ?? (state.account ? syntheticLabel : null);
          if (state.account && label) {
            const name = `● signed in as ${state.account}`;
            if (label === syntheticLabel) {
              label.title = name;
              label.textContent = name;
              auth.prepend(label);
              // This synthetic combination has an account label as well as all the device controls.
              // Make room for the extra slot while keeping all the real auth controls whole.
              brand.style.display = "none";
            } else {
              setText(label, name);
            }
          }
          // Let the renderer's mutation observer fit this fixture before measuring it.
          await fit();

          if (innerWidth !== width) return result(`${cell}: viewport is ${innerWidth} px`);
          const accountFloor = label ? 9 * ch(label) : 0;
          const floorStress = minimum && id === "tokyo-night" && state.floorStress;
          if (floorStress && label) {
            // Use the protected button to consume the remaining room down to the account floor.
            const padding = parseFloat(style(top).paddingRight);
            const surplus = width - padding - rect(theme).right;
            button.style.minWidth = `${rect(button).width + rect(label).width - accountFloor + surplus + 2}px`;
            theme.textContent = theme.textContent;
            await fit();
            if (rect(label).width > accountFloor + 1) return result(`${cell}: floor stress did not reach the 9ch account floor (${rect(label).width} > ${accountFloor})`);
          }
          if (measure) {
            const compact = top.hasAttribute("data-compact");
            const tight = top.hasAttribute("data-tight");
            delete top.dataset.compact;
            delete top.dataset.tight;
            top.style.width = "max-content";
            fullWidths.push({ state: state.name, theme: id, font, width: rect(top).width });
            top.style.removeProperty("width");
            if (compact) top.dataset.compact = "";
            if (tight) top.dataset.tight = "";
          }
          // Keep all tabs and the session whenever the shrink order alone can fit the row.
          // At 1280 px it can do so for every fixture, even when the full labels need to shrink.
          if (top.hasAttribute("data-compact")) {
            if (width === 1280) return result(`${cell}: compacted even though the shrink order fits`);
            compactCells.push(`${state.name} / ${id} / ${font}`);
          }
          if (top.hasAttribute("data-compact") || top.hasAttribute("data-tight")) shrunkCells.push(`${state.name} / ${id} / ${font}`);
          for (const el of Array.from(top.querySelectorAll(".tab.off, #session"))) {
            if ((style(el).display === "none") !== top.hasAttribute("data-compact")) {
              return result(`${cell}: inactive tabs and session visibility disagrees with the compact tier`);
            }
          }
          if (top.scrollWidth > top.clientWidth) return result(`${cell}: top bar scrolls (${top.scrollWidth} > ${top.clientWidth})`);
          if (!protectedItem(theme) || !protectedItem(theme.parentElement!)) return result(`${cell}: theme chip or wrapper shrinks or clips (${row(theme)})`);
          // The theme chip ends at the bar's right padding, as the fit measures it, not at the window edge.
          // (The floor-stress fixture widens the auth button past the room on purpose.)
          const rightEdge = top.clientWidth - parseFloat(style(top).paddingRight);
          if (!floorStress && rect(theme).right > rightEdge + 1 / 64) {
            return result(`${cell}: theme chip reaches ${(rect(theme).right - rightEdge).toFixed(2)} px into the right padding`);
          }
          if (!protectedItem(button)) return result(`${cell}: auth button shrinks or clips (${row(button)})`);
          if (state.name.startsWith("signing-in")) {
            if (!client.querySelector("[data-client]") || model.hidden) return result(`${cell}: signing-in fixture has no open session with client chips`);
            if (!code || !signing || !protectedItem(code) || !protectedItem(signing)) {
              return result(`${cell}: device code or signing-in label is missing, shrinks or clips (${code ? row(code) : "missing code"})`);
            }
          }
          if (overlap(top) || overlap(auth)) return result(`${cell}: top bar items overlap`);

          const modelClipped = model.scrollWidth > model.clientWidth;
          const labelClipped = label !== null && label.scrollWidth > label.clientWidth;
          if (!model.hidden && rect(model).width < modelFloor - 1) return result(`${cell}: the model fell below its 12ch floor`);
          if (label) {
            if (rect(label).width < accountFloor - 1 / 32) {
              return result(`${cell}: the account label fell below its 9ch floor (${rect(label).width} < ${accountFloor})`);
            }
            const prefix = document.createRange();
            prefix.setStart(label.firstChild!, 0);
            prefix.setEnd(label.firstChild!, 8);
            const text = prefix.getBoundingClientRect();
            const box = rect(label);
            if (text.width <= 0 || text.left < 0 || text.right > Math.min(box.right, innerWidth)) {
              return result(`${cell}: fewer than eight signed-in characters fit (${row(label)})`);
            }
          }
          for (const el of [model, note, ...(label ? [label] : []), ...Array.from(client.querySelectorAll<HTMLElement>(".chip"))]) {
            const hidden = style(el).display === "none";
            if (hidden && !el.textContent) continue;
            const clipped = hidden || el.scrollWidth > el.clientWidth || (client.contains(el) && rect(el).right > rect(client).right);
            const hasFullTitle = (el === label || el === model) ? el.title.startsWith(el.textContent!) : el.title === el.textContent;
            if (clipped && (!el.title || !hasFullTitle)) {
              return result(`${cell}: clipped text has no full title (${el.textContent})`);
            }
            if (clipped && !hidden && style(el).textOverflow !== "ellipsis") {
              return result(`${cell}: clipped text has no ellipsis (${el.textContent})`);
            }
          }
          if (modelClipped && rect(note).width > 0) {
            return result(`${cell}: the model shrank before the note reached zero`);
          }
          if (labelClipped && top.hasAttribute("data-tight") && (rect(note).width > 0 || rect(model).width > modelFloor + 1)) {
            return result(`${cell}: the account label shrank before the note and model reached their floors`);
          }
          if (labelClipped && top.hasAttribute("data-tight") && rect(client).width > 1 / 64) {
            return result(`${cell}: the account label shrank before the client chips reached their zero-width floor (${rect(client).width}px remain)`);
          }
          if (top.hasAttribute("data-compact") && !note.textContent) {
            // The spacer absorbs the missing gap at fixed width, so compare intrinsic positions.
            top.style.width = "max-content";
            const neighbours = [note.previousElementSibling!, note.nextElementSibling!];
            const before = neighbours.map((el) => rect(el).left);
            const noteWidth = rect(note).width;
            note.style.display = "none";
            const noGap = neighbours.every((el, i) => rect(el).left === before[i]);
            note.style.removeProperty("display");
            top.style.removeProperty("width");
            if (noteWidth !== 0 || !noGap) return result(`${cell}: empty model note leaves a gap`);
          }
        }
      }
    }
    return result(null);
  } finally {
    restore();
    setFont("page");
    root.dataset.theme = initialTheme;
    theme.textContent = initialThemeText;
  }
}

type Page = <T>(script: string) => Promise<T>;
type Wait = (what: string, script: string) => Promise<void>;

export function topBarSmoke(win: BrowserWindow, js: Page, until: Wait) {
  const [width] = win.getSize() as [number, number];
  const [contentWidth, contentHeight] = win.getContentSize() as [number, number];
  const [minWidth] = win.getMinimumSize() as [number, number];
  const minContentWidth = minWidth - (width - contentWidth);
  const sweep = [...new Set([minContentWidth, ...widths].filter((item) => item >= minContentWidth))]
    .sort((a, b) => a - b);

  const resize = async (next: number) => {
    win.setContentSize(next, contentHeight);
    await until(`the ${next} px layout`, `innerWidth === ${next}`);
  };

  const frames = () => js("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
  const atWidth = async <T>(next: number, check: () => Promise<T>): Promise<T> => {
    const [minimumWidth, minimumHeight] = win.getMinimumSize() as [number, number];
    const minimumContentWidth = minimumWidth - (width - contentWidth);
    const belowMinimum = next < minimumContentWidth;
    try {
      if (belowMinimum) win.setMinimumSize(next + (width - contentWidth), minimumHeight);
      await resize(next);
      await frames();
      if (await js<number>("innerWidth") !== next) throw new Error(`Expected a ${next} px viewport for the layout check`);
      return await check();
    } finally {
      if (belowMinimum) win.setMinimumSize(minimumWidth, minimumHeight);
      await resize(contentWidth);
      await frames();
    }
  };

  const layout = () => js<{ compact: boolean; tight: boolean; visible: boolean; custom: string[] }>(`(() => {
    const top = document.querySelector(".top");
    return {
      compact: top.hasAttribute("data-compact"),
      tight: top.hasAttribute("data-tight"),
      visible: [...top.querySelectorAll(".tab.off, #session")].every((el) => el.getClientRects().length > 0),
      custom: [...top.style].filter((name) => name.startsWith("--")),
    };
  })()`);

  const restoreLight = async (selectTheme: (id: string) => Promise<void>) => {
    if (await js<string>("document.documentElement.dataset.theme") !== "light") await selectTheme("light");
  };

  return {
    minContentWidth,
    contentWidth,
    atWidth,
    async checkResize() {
      await resize(1300);
      await frames();
      try {
        for (const width of [900, 1300]) {
          const before = await js<number>("window.topBarSmoke.fitCount");
          await resize(width);
          await frames();
          const fits = await js<number>("window.topBarSmoke.fitCount") - before;
          if (fits < 1) throw new Error(`${width} px: resize alone did not fit the top bar`);
          const scrolls = await js<boolean>(`(() => {
            const top = document.querySelector(".top");
            return top.scrollWidth > top.clientWidth;
          })()`);
          if (scrolls) throw new Error(`${width} px: the top bar scrolls after resizing`);
          const { compact, tight } = await layout();
          if ((compact || tight) !== (width === 900)) {
            throw new Error(`${width} px: resize did not cross the top bar's shrink threshold`);
          }
        }
      } finally {
        await resize(contentWidth);
        await frames();
      }
    },
    async checkShrinkGrow(phase: AuthPhase, selectTheme: (id: string) => Promise<void>) {
      const sessionText = (value: string) => js<string>(`(() => {
        const session = document.querySelector("#session");
        const previous = session.textContent;
        session.textContent = ${JSON.stringify(value)};
        return previous;
      })()`);
      // The real device code row needs tight mode even at 1280 px. Shorten only the
      // session label for this cleanup fixture; the matrix still covers the real label.
      let saved: string | null = null;
      try {
        if (phase === "signing-in") saved = await sessionText("s");
        for (const id of ["tokyo-night", "light"]) {
          await selectTheme(id);
          await resize(760);
          await frames();
          const narrow = await layout();
          if (!narrow.compact || narrow.visible) throw new Error(`760 px / ${phase} / ${id}: expected compact layout`);
          await resize(1280);
          await frames();
          const wide = await layout();
          if (wide.compact || wide.tight || !wide.visible || wide.custom.length > 0) {
            throw new Error(`1280 px / ${phase} / ${id}: layout did not clear after growing (${JSON.stringify(wide)})`);
          }
        }
      } finally {
        if (saved !== null) await sessionText(saved);
        await resize(contentWidth);
        await restoreLight(selectTheme);
        await frames();
      }
    },
    async checkThemeSwitch(selectTheme: (id: string) => Promise<void>, step: (message: string) => void) {
      const width = 1312;
      const check = async (id: string, expectedTight: boolean, fit?: { before: number; afterMutation: number }) => {
        await frames();
        const measured = await js<{ tight: boolean; scroll: number; client: number; themeLeft: number; themeRight: number; fits: number }>(`(() => {
          const top = document.querySelector(".top");
          const chip = document.querySelector("#theme").getBoundingClientRect();
          return {
            tight: top.hasAttribute("data-tight"),
            scroll: top.scrollWidth,
            client: top.clientWidth,
            themeLeft: chip.left,
            themeRight: chip.right,
            fits: window.topBarSmoke.fitCount,
          };
        })()`);
        if (fit && (fit.afterMutation <= fit.before || measured.fits <= fit.before)) {
          throw new Error(`${width} px / signed-in / ${id}: changing data-theme alone did not fit the top bar`);
        }
        const { compact, custom } = await layout();
        if (compact || measured.tight !== expectedTight || (!expectedTight && custom.length) ||
            measured.scroll > measured.client || measured.themeLeft < 0 || measured.themeRight > width) {
          const trigger = fit ? "data-theme alone" : "theme menu";
          throw new Error(`${width} px / signed-in / ${id}: ${trigger} fit failed (${JSON.stringify(measured)})`);
        }
      };
      let widthRule: number | undefined;
      let savedAccount: string | undefined;
      try {
        await resize(width);
        savedAccount = await js<string>(`(() => {
          const account = document.querySelector("#auth [data-signed-in]");
          const savedAccount = account.textContent;
          account.textContent = "● signed in as " + "Account".repeat(3);
          return savedAccount;
        })()`);
        await check("light", false);
        await selectTheme("tokyo-night");
        await check("tokyo-night", true);
        await selectTheme("light");
        await check("light", false);
        step(`top bar refit for live Light → Tokyo Night → Light at ${width} px`);

        // With the Light label fixed, reserve the extra space the longer Tokyo Night label would need.
        widthRule = await js<number>(`document.styleSheets[0].insertRule(
          'html[data-theme="tokyo-night"] .top { padding-left: 60px; }'
        )`);
        for (const id of ["tokyo-night", "light"]) {
          // Take a count at mutation delivery too, before a later resize or font event can mask a missing fit.
          const fit = await js<{ before: number; afterMutation: number }>(`(async () => {
            const before = window.topBarSmoke.fitCount;
            document.documentElement.dataset.theme = ${JSON.stringify(id)};
            await Promise.resolve();
            return { before, afterMutation: window.topBarSmoke.fitCount };
          })()`);
          await check(id, id === "tokyo-night", fit);
        }
        step(`top bar refit for data-theme alone from Light → Tokyo Night → Light at ${width} px`);
      } finally {
        if (widthRule !== undefined) await js(`document.styleSheets[0].deleteRule(${widthRule})`);
        if (savedAccount !== undefined) {
          await js(`document.querySelector("#auth [data-signed-in]").textContent = ${JSON.stringify(savedAccount)}`);
        }
        await resize(contentWidth);
        await restoreLight(selectTheme);
        await frames();
      }
    },
    async checkMeasurementFailure() {
      await atWidth(900, async () => {
        const measurement = await js<{ threw: boolean; inlineWidth: string; recovered: boolean }>(`(async () => {
          const top = document.querySelector(".top");
          const session = document.getElementById("session");
          const probe = window.topBarSmoke;
          const failure = new Error("top bar smoke measurement failure");
          let threw = false;
          const onError = (event) => {
            if (event.error !== failure) return;
            threw = true;
            event.preventDefault();
          };
          const render = () => {
            // Force render to restore this observed label and trigger a fit.
            session.textContent += " smoke";
            probe.render();
          };
          const compact = top.hasAttribute("data-compact");
          const tight = top.hasAttribute("data-tight");
          window.addEventListener("error", onError);
          top.getBoundingClientRect = () => {
            delete top.getBoundingClientRect;
            throw failure;
          };
          try {
            render();
            await Promise.resolve();
            const inlineWidth = top.style.width;
            const before = probe.fitCount;
            render();
            await Promise.resolve();
            return {
              threw,
              inlineWidth,
              recovered: probe.fitCount > before && top.style.width === "" &&
                top.hasAttribute("data-compact") === compact && top.hasAttribute("data-tight") === tight &&
                top.scrollWidth <= top.clientWidth,
            };
          } finally {
            delete top.getBoundingClientRect;
            window.removeEventListener("error", onError);
          }
        })()`);
        if (!measurement.threw) throw new Error("The measurement fixture did not throw during a fit.");
        if (measurement.inlineWidth) throw new Error(`The throwing measurement left inline width ${measurement.inlineWidth}.`);
        if (!measurement.recovered) throw new Error("The top bar did not fit after the throwing measurement.");
      });
    },
    async checkHiddenChanges() {
      const ids = ["model-note", "session"];
      const saved = await js<boolean[]>(`${JSON.stringify(ids)}.map((id) => document.getElementById(id).hidden)`);
      try {
        for (const id of ids) {
          for (const hidden of [true, false]) {
            const fits = await js<number>(`(async () => {
              const el = document.getElementById(${JSON.stringify(id)});
              if (el.hidden === ${hidden}) throw new Error("Expected the hidden attribute to change");
              const before = window.topBarSmoke.fitCount;
              el.hidden = ${hidden};
              await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
              return window.topBarSmoke.fitCount - before;
            })()`);
            if (fits !== 1) throw new Error(`#${id} hidden=${hidden}: fitted the top bar ${fits} times (expected 1)`);
          }
        }
      } finally {
        await js(`${JSON.stringify(ids)}.forEach((id, i) => {
          const el = document.getElementById(id);
          const hidden = ${JSON.stringify(saved)}[i];
          if (el.hidden !== hidden) el.hidden = hidden;
        })`);
        await frames();
      }
    },
    async checkFontLoad() {
      const loaded = await js<{ trusted: boolean; beforeWidth: number; afterWidth: number; fits: number }>(`(async () => {
        await document.fonts.ready;
        const chip = document.querySelector("#theme");
        const face = new FontFace("Smoke Late Mono", 'url("./fonts/JetBrainsMono-Regular.woff2")');
        const oldFamily = chip.style.fontFamily;
        try {
          chip.style.fontFamily = '"Smoke Late Mono", Arial, sans-serif';
          const beforeWidth = chip.getBoundingClientRect().width;
          const before = window.topBarSmoke.fitCount;
          const done = new Promise((resolve) => {
            const listener = (event) => {
              if (!event.fontfaces.includes(face)) return;
              document.fonts.removeEventListener("loadingdone", listener);
              clearTimeout(timeout);
              resolve(event.isTrusted);
            };
            const timeout = setTimeout(() => {
              document.fonts.removeEventListener("loadingdone", listener);
              resolve(false);
            }, 5000);
            document.fonts.addEventListener("loadingdone", listener);
          });
          document.fonts.add(face);
          await face.load();
          const trusted = await done;
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return {
            trusted,
            beforeWidth,
            afterWidth: chip.getBoundingClientRect().width,
            fits: window.topBarSmoke.fitCount - before,
          };
        } finally {
          chip.style.fontFamily = oldFamily;
          document.fonts.delete(face);
        }
      })()`);
      if (!loaded.trusted || Math.abs(loaded.afterWidth - loaded.beforeWidth) < 1 || loaded.fits < 1) {
        throw new Error(`The late font did not change metrics and refit the top bar (${JSON.stringify(loaded)})`);
      }
      return `${loaded.beforeWidth} → ${loaded.afterWidth} px, ${loaded.fits} fit(s)`;
    },
    async checkThemeEdge() {
      const failure = await js<string | null>(`(async () => {
        const top = document.querySelector(".top");
        const theme = document.querySelector("#theme");
        const cell = innerWidth + " px / signed-in / light / page / fractional theme overflow";
        const rightEdge = top.clientWidth - parseFloat(getComputedStyle(top).paddingRight);
        const refit = async () => {
          theme.textContent = theme.textContent;
          await Promise.resolve();
        };
        try {
          theme.style.transform = "translateX(" + (rightEdge + 0.25 - theme.getBoundingClientRect().right) + "px)";
          if (top.scrollWidth !== top.clientWidth || theme.getBoundingClientRect().right <= rightEdge) {
            return cell + ": the fixture did not isolate theme overflow from integer scroll width";
          }
          await refit();
          if (!top.hasAttribute("data-tight")) return cell + ": the theme edge overflow did not enter tight mode";
          return null;
        } finally {
          theme.style.removeProperty("transform");
          await refit();
        }
      })()`);
      if (failure) throw new Error(failure);
    },
    async sweep(phase: AuthPhase) {
      const states: Stress[] = [{ name: phase }];
      if (phase === "signed-in") states.push(
        { name: "signed-in long model", model: longModel },
        { name: "signed-in note", note: fallbackNote },
        { name: "signed-in longer account", account: "Account".repeat(3) },
        { name: "signed-in long model, note and account", model: longModel, note: fallbackNote, account: accountName, floorStress: true },
      );
      if (phase === "signing-in") states.push(
        // The brand stays visible here (no synthetic account label), as a person signing in sees the bar.
        { name: "signing-in note", note: fallbackNote },
        { name: "signing-in long model, note and account", model: longModel, note: fallbackNote, account: accountName, floorStress: true },
      );
      await js("document.fonts.ready.then(() => true)");
      const started = performance.now();
      let cells = 0;
      let denseCells = 0;
      let denseMs = 0;
      /** What each width drew: the cells drawn compact, and the cells drawn tight or compact. */
      const drawn = new Map<number, { compact: string[]; shrunk: string[] }>();
      const count = themes.length * states.length * 2;
      const checkAt = async (width: number) => {
        const seen = drawn.get(width);
        if (seen) return seen;
        await resize(width);
        const minimum = width === minContentWidth;
        if (minimum && win.getSize()[0] !== minWidth) {
          throw new Error(`${width} px / ${phase} / light / page: native width ${win.getSize()[0]} px differs from the minimum ${minWidth} px`);
        }
        const { failure, fullWidths, compactCells, shrunkCells } = await js<{
          failure: string | null; fullWidths: FullWidth[]; compactCells: string[]; shrunkCells: string[];
        }>(
          `(${checkCells})(${JSON.stringify(themes)}, ${JSON.stringify(states)}, ${width}, ${minimum}, ${width === sweep.at(-1)})`,
        );
        if (failure) throw new Error(failure);
        if (fullWidths.length) console.log(`smoke: top bar intrinsic widths ${JSON.stringify(fullWidths)}`);
        cells += count;
        const tiers = { compact: compactCells, shrunk: shrunkCells };
        drawn.set(width, tiers);
        return tiers;
      };
      const signature = (tiers: { compact: string[]; shrunk: string[] }) => JSON.stringify([tiers.compact, tiers.shrunk]);
      const changes: number[] = [];
      try {
        // Every coarse width, then each bracket whose ends drew differently is bisected down to the
        // widths where a cell changes tier (the first width drawn the new way).
        for (const width of sweep) await checkAt(width);
        const bisect = async (lo: number, hi: number): Promise<void> => {
          const [low, high] = [await checkAt(lo), await checkAt(hi)];
          if (signature(low) === signature(high)) return;
          if (hi - lo <= 1) {
            changes.push(hi);
            return;
          }
          const mid = Math.floor((lo + hi) / 2);
          await bisect(lo, mid);
          await bisect(mid, hi);
        };
        // Not from the native minimum: its floor-stress fixture draws differently there on purpose.
        for (let i = 1; i < sweep.length; i++) if (sweep[i - 1] !== minContentWidth) await bisect(sweep[i - 1]!, sweep[i]!);

        // Every width within DENSE_REACH px of a change, one by one, ascending.
        const dense = [...new Set(changes.flatMap((at) => Array.from({ length: 2 * DENSE_REACH + 1 }, (_, i) => at - DENSE_REACH + i)))]
          .filter((width) => width >= minContentWidth && width <= sweep.at(-1)!)
          .sort((a, b) => a - b);
        const denseStarted = performance.now();
        for (const width of dense) {
          const before = cells;
          await checkAt(width);
          denseCells += cells - before;
        }
        denseMs = performance.now() - denseStarted;

        // Every width drawn from STEADY_FROM up, ascending: once a cell has its full row (tabs and
        // session), it keeps it at every wider width.
        let previouslyCompact: string[] | undefined;
        for (const width of [...drawn.keys()].filter((w) => w >= STEADY_FROM).sort((a, b) => a - b)) {
          const { compact } = drawn.get(width)!;
          const returned = previouslyCompact && compact.find((cell) => !previouslyCompact!.includes(cell));
          if (returned) throw new Error(`${width} px / ${returned}: compact returned at a wider width`);
          previouslyCompact = compact;
        }
      } finally {
        await resize(contentWidth);
        // Let the ResizeObserver finish before the caller counts fits caused by actual state changes.
        await frames();
      }
      return `${cells} ${phase} cells, 0 failures, ${((performance.now() - started) / 1000).toFixed(2)} s ` +
        `(${denseCells} dense cells within ${DENSE_REACH} px of the tier changes at ${changes.join(", ") || "none"} px, in ${(denseMs / 1000).toFixed(2)} s)`;
    },
  };
}
