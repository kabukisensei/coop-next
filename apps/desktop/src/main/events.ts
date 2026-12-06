import type { StreamFrame } from "@coop/daemon";

/** Pause before reconnecting a dropped stream (well above Windows' ~15.6 ms timer tick). */
const RECONNECT_MS = 500;

/**
 * Splits SSE text into frames: one JSON object per `data:` line, events separated by a blank line.
 * Returns the frames and the unfinished tail. A frame that is not a JSON object with a `type` is dropped.
 */
export function parseSse(buffer: string): { frames: StreamFrame[]; rest: string } {
  const frames: StreamFrame[] = [];
  const blocks = buffer.split("\n\n");
  const rest = blocks.pop() ?? "";
  for (const block of blocks) {
    for (const line of block.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      try {
        const frame = JSON.parse(line.slice(6)) as unknown;
        if (typeof frame === "object" && frame !== null && typeof (frame as { type?: unknown }).type === "string") {
          frames.push(frame as StreamFrame);
        }
      } catch {
        // A malformed frame is skipped; the next snapshot (on reconnect) corrects any gap.
      }
    }
  }
  return { frames, rest };
}

/**
 * Follows the daemon's SSE stream for one session and hands each frame on. When the stream drops it
 * reconnects, and the daemon starts again from hello and a fresh snapshot. Returns a stop function.
 */
export function openEventStream(
  url: URL,
  authorization: string,
  onFrame: (frame: StreamFrame) => void,
  onState: (state: "connected" | "reconnecting") => void,
): () => void {
  let stopped = false;
  let controller: AbortController | undefined;
  let timer: NodeJS.Timeout | undefined;

  const connect = async () => {
    controller = new AbortController();
    try {
      const res = await fetch(url, { headers: { authorization }, signal: controller.signal });
      if (!res.ok || !res.body) throw new Error(`stream answered ${res.status}`);
      onState("connected");
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk as Uint8Array, { stream: true });
        const parsed = parseSse(buffer);
        buffer = parsed.rest;
        for (const frame of parsed.frames) onFrame(frame);
      }
    } catch {
      // Dropped, refused or aborted: reconnect below unless stopped.
    }
    if (stopped) return;
    onState("reconnecting");
    timer = setTimeout(() => void connect(), RECONNECT_MS);
  };
  void connect();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    controller?.abort();
  };
}
