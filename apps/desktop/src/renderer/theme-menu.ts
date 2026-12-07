import { isWindowTheme, type CoopBridge, type WindowTheme } from "../shared/bridge.ts";

export class ThemeMenu {
  private selection = 0;
  private readonly doc: Document;
  private readonly bridge: Pick<CoopBridge, "themeGet" | "themeSet">;
  private readonly chip: HTMLButtonElement;
  private readonly menu: HTMLElement;
  private readonly items: HTMLButtonElement[];

  constructor(
    doc: Document,
    bridge: Pick<CoopBridge, "themeGet" | "themeSet">,
    mayOpen: () => boolean,
    onError: () => void,
  ) {
    this.doc = doc;
    this.bridge = bridge;
    this.chip = doc.querySelector<HTMLButtonElement>("#theme")!;
    this.menu = doc.getElementById("theme-menu")!;
    this.items = [...this.menu.querySelectorAll<HTMLButtonElement>("button")];
    this.chip.addEventListener("pointerdown", (event) => {
      // Keep item focus until a click on the expanded chip closes the menu.
      if (!this.menu.hidden) event.preventDefault();
    });
    this.chip.addEventListener("click", () => {
      if (!this.menu.hidden) return this.close(true);
      if (!mayOpen()) return;
      this.menu.hidden = false;
      this.chip.setAttribute("aria-expanded", "true");
      this.menu.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    });
    this.menu.addEventListener("focusout", (event) => {
      if (!(event.relatedTarget instanceof Node) || !this.menu.contains(event.relatedTarget)) this.close(false);
    });
    doc.addEventListener("click", (event) => {
      if (!event.composedPath().includes(this.chip) && !event.composedPath().includes(this.menu)) this.close(false);
    });
    for (const item of this.items) {
      item.addEventListener("click", () => {
        const theme = item.dataset.pickTheme;
        if (this.menu.hidden || !isWindowTheme(theme)) return;
        this.close(true);
        const selection = ++this.selection;
        void this.bridge.themeSet(theme).then((saved) => {
          if (selection === this.selection) this.apply(saved);
        }, async () => {
          if (selection !== this.selection) return;
          onError();
          // An earlier queued choice may have succeeded before this one failed.
          const current = await this.bridge.themeGet().catch(() => undefined);
          if (current !== undefined && selection === this.selection) this.apply(current);
        });
      });
    }
  }

  async load(): Promise<void> {
    const selection = this.selection;
    const theme = await this.bridge.themeGet().catch(() => "system" as const);
    if (selection === this.selection) this.apply(theme);
  }

  private apply(theme: WindowTheme): void {
    this.doc.documentElement.dataset.theme = theme;
    this.chip.textContent = `theme: ${theme}`;
    for (const item of this.items) item.setAttribute("aria-checked", String(item.dataset.pickTheme === theme));
  }

  private close(restoreFocus: boolean): void {
    if (this.menu.hidden) return;
    this.menu.hidden = true;
    this.chip.setAttribute("aria-expanded", "false");
    if (restoreFocus) this.chip.focus();
  }

  /** An open theme menu owns its keys before the page considers any card or turn shortcut. */
  key(event: KeyboardEvent): boolean {
    if (this.menu.hidden) return false;
    // Tab may move focus out of the menu.
    if (event.key === "Tab") return true;
    event.preventDefault();
    if (event.isComposing) return true;
    const index = this.items.indexOf(this.doc.activeElement as HTMLButtonElement);
    const length = this.items.length;
    switch (event.key) {
      case "Escape": this.close(true); break;
      case "Enter":
      case " ": if (!event.repeat) this.items[index]?.click(); break;
      case "ArrowUp": this.items[(index + length - 1) % length]?.focus(); break;
      case "ArrowDown": this.items[(index + 1) % length]?.focus(); break;
      case "Home": this.items[0]?.focus(); break;
      case "End": this.items.at(-1)?.focus(); break;
    }
    return true;
  }
}
