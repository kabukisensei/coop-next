/**
 * The end of a session (the window closed, or the self-test done): the window's event stream stops,
 * every attachment the host holds unsent is forgotten (and an intake still under way holds nothing:
 * `AttachmentStore.clear`), then the daemon is closed.
 */
export async function closeSession(parts: {
  stopStream?: (() => void) | undefined;
  attachments?: { clear(): void } | undefined;
  host?: { close(): Promise<void> } | undefined;
}): Promise<void> {
  parts.stopStream?.();
  parts.attachments?.clear();
  await parts.host?.close();
}
