import type { ArtifactsPage, CoopBridge } from "../shared/bridge.ts";
import { draw, type DocLike } from "./dom.ts";
import { renderArtifacts, type ArtifactsViewState } from "./view.ts";

type WorkspaceView = "chat" | "artifacts";
const emptyPage = (): ArtifactsViewState => ({ artifacts: [], total: 0, loading: false, lastLoaded: null });

export class ArtifactsView {
  private view: WorkspaceView = "chat";
  private sessionId: string | undefined;
  private page = emptyPage();
  private drawn: ArtifactsViewState | undefined;
  private sessionRevision = 0;
  private revealRevision = 0;
  private readonly bridge: Pick<CoopBridge, "request" | "copy" | "reveal">;
  private readonly sessionPath: (rest: string, sessionId: string) => string;
  private readonly changed: () => void;

  constructor(
    bridge: Pick<CoopBridge, "request" | "copy" | "reveal">,
    sessionPath: (rest: string, sessionId: string) => string,
    changed: () => void,
  ) {
    this.bridge = bridge;
    this.sessionPath = sessionPath;
    this.changed = changed;
  }

  get active(): boolean {
    return this.view === "artifacts" && this.sessionId !== undefined;
  }

  setSession(sessionId: string | undefined): void {
    if (sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    this.sessionRevision++;
    this.page = emptyPage();
    if (this.active) void this.load();
  }

  select(view: WorkspaceView): void {
    if (this.view === view || (view === "artifacts" && this.sessionId === undefined)) return;
    this.view = view;
    if (this.active) {
      this.sessionRevision++;
      this.page = emptyPage();
      void this.load();
    } else {
      this.changed();
    }
  }

  /** Returns whether the workspace is showing artifacts in place of the chat. */
  draw(doc: DocLike, stream: HTMLElement, composerSection: HTMLElement): boolean {
    composerSection.hidden = this.active;
    if (!this.active) {
      this.drawn = undefined;
      return false;
    }
    if (this.drawn !== this.page) {
      draw(doc, stream, renderArtifacts(this.page, this.sessionId!));
      this.drawn = this.page;
    }
    return true;
  }

  async act(action: string, id: string): Promise<void> {
    if (!this.active) return;
    switch (action) {
      case "artifacts-refresh":
        return this.load();
      case "artifacts-retry":
        if (this.page.error) return this.load(this.page.error.cursor);
        return;
      case "artifacts-more":
        if (this.page.nextCursor) return this.load(this.page.nextCursor);
        return;
      case "artifacts-copy":
      case "artifacts-reveal": {
        if (id === "") return;
        const row = this.page.artifacts[Number(id)];
        if (!row) return;
        if (action === "artifacts-copy") return this.bridge.copy(row.path);
        const session = this.sessionRevision;
        const revision = ++this.revealRevision;
        const result = await this.bridge.reveal(row.path).catch(() => ({ ok: false as const, message: "The file manager could not show that file." }));
        if (session !== this.sessionRevision || revision !== this.revealRevision) return;
        const index = this.page.artifacts.indexOf(row);
        if (index < 0) return;
        const { revealNotice: _, ...page } = this.page;
        this.page = result.ok ? page : { ...page, revealNotice: { index, message: result.message } };
        this.changed();
      }
    }
  }

  private async load(cursor?: string): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId || this.page.loading) return;
    const revision = this.sessionRevision;
    const { error: _, ...page } = this.page;
    this.page = { ...page, loading: true };
    this.changed();
    try {
      const path = this.sessionPath(cursor ? `/artifacts/${cursor}` : "/artifacts", sessionId);
      const response = await this.bridge.request({ method: "GET", path }).catch(() => {
        throw new Error("Could not load artifacts.");
      });
      if (response.status !== 200) {
        const body = response.body as { error?: unknown } | null;
        throw new Error(typeof body?.error === "string" ? body.error : "Could not load artifacts.");
      }
      if (revision !== this.sessionRevision) return;
      const { artifacts, total, nextCursor } = response.body as ArtifactsPage;
      const rows = new Map<string, ArtifactsPage["artifacts"][number]>();
      for (const row of cursor ? [...this.page.artifacts, ...artifacts] : artifacts) {
        rows.set(JSON.stringify([row.sessionId, row.path]), row);
      }
      this.page = {
        artifacts: [...rows.values()],
        total,
        ...(typeof nextCursor === "string" && /^[A-Za-z0-9_-]{43}$/.test(nextCursor) ? { nextCursor } : {}),
        ...(cursor && this.page.revealNotice ? { revealNotice: this.page.revealNotice } : {}),
        loading: false,
        lastLoaded: Date.now(),
      };
    } catch (error) {
      if (revision !== this.sessionRevision) return;
      this.page = {
        ...this.page, loading: false,
        error: { cursor, message: error instanceof Error ? error.message : "Could not load artifacts." },
      };
    }
    this.changed();
  }
}
