import test from "node:test";
import assert from "node:assert/strict";

import { AttachmentStore, type IntakeFs } from "../apps/desktop/src/main/attach.ts";
import type { AttachmentView } from "../apps/desktop/src/shared/bridge.ts";

// A3 fix round 1: the intake's hardening after review (names a path really has, image headers, many
// calls at once, the read itself, the places the app keeps to itself, dropped bytes, pasting).

type FakeStat = { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; size: number | bigint; dev: number | bigint; ino: number | bigint };

/** A regular file's stat, as node gives it (numbers, or bigints when asked). */
function fileStat(size: number, dev: bigint = 1n, ino: bigint = 2n, opts?: { bigint?: boolean }): FakeStat {
  const big = opts?.bigint === true;
  return {
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
    size: big ? BigInt(size) : size,
    dev: big ? dev : Number(dev),
    ino: big ? ino : Number(ino),
  };
}

const linkStat: FakeStat = { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true, size: 0, dev: 1, ino: 3 };

/** A file handle over `content`, recording what was read. */
function fakeHandle(content: Buffer, stat: (opts?: { bigint?: boolean }) => FakeStat, onRead: (n: number) => void = () => undefined) {
  return {
    stat: async (opts?: { bigint?: boolean }) => stat(opts),
    read: async (buffer: Buffer, offset: number, length: number, position: number) => {
      const n = Math.max(0, Math.min(length, content.length - position));
      content.copy(buffer, offset, position, position + n);
      onRead(n);
      return { bytesRead: n, buffer };
    },
    close: async () => undefined,
  };
}

/**
 * An injected filesystem: `files` maps a real path to its content, `links` maps a supplied path to the
 * real path `realpath` answers (a link's target, or a Windows 8.3 short name's long name), `symlinks`
 * the supplied paths `lstat` reports as links. Records every path opened.
 */
function fakeFs(spec: { files: Record<string, string>; real?: Record<string, string>; symlinks?: string[] }): { fs: IntakeFs; opened: string[] } {
  const opened: string[] = [];
  const realOf = (p: string) => spec.real?.[p] ?? p;
  const fs: IntakeFs = {
    lstat: (async (p: string) => (spec.symlinks?.includes(p) ? linkStat : fileStat(Buffer.byteLength(spec.files[realOf(p)] ?? "")))) as never,
    stat: (async (p: string, opts?: { bigint?: boolean }) => fileStat(Buffer.byteLength(spec.files[p] ?? ""), 1n, 2n, opts)) as never,
    realpath: (async (p: string) => realOf(p)) as never,
    open: (async (p: string) => {
      opened.push(p);
      const content = Buffer.from(spec.files[p] ?? "");
      return fakeHandle(content, (opts) => fileStat(content.length, 1n, 2n, opts));
    }) as never,
  };
  return { fs, opened };
}

const codes = (chips: AttachmentView[]) => chips.map((c) => c.refused?.code ?? "ok");

// ---------------------------------------------------------------- Major 3: the name a path really has

test("desktop attach: the name a path really has is judged too: a link notes.txt -> .env, and a Windows 8.3 short name of a secret file, are refused before they are read", async () => {
  // POSIX: a link in the same folder whose own name is harmless.
  const posix = fakeFs({
    files: { "/home/p/work/.env": "GREETING=hello\n", "/home/p/work/tool.exe": "MZ", "/home/p/work/real.md": "# real\n" },
    real: { "/home/p/work/notes.txt": "/home/p/work/.env", "/home/p/work/readme.txt": "/home/p/work/tool.exe", "/home/p/work/alias.md": "/home/p/work/real.md" },
    symlinks: ["/home/p/work/notes.txt", "/home/p/work/readme.txt", "/home/p/work/alias.md"],
  });
  const onPosix = await new AttachmentStore({ platform: "linux", fs: posix.fs }).addPaths(["/home/p/work/notes.txt", "/home/p/work/readme.txt", "/home/p/work/alias.md"], []);
  assert.deepEqual(codes(onPosix), ["attachment_secret_name", "attachment_type_unsupported", "ok"]);
  assert.deepEqual(posix.opened, ["/home/p/work/real.md"], "only the harmless link's target is read, by its real path");

  // Windows: an 8.3 short name hides the secret word; realpath answers the long name. Also a link.
  const win = fakeFs({
    files: { "C:\\work\\my_secret.txt": "x=1\n", "C:\\work\\id_rsa": "key", "C:\\work\\region-report.md": "# report\n" },
    real: { "C:\\work\\MY_SEC~1.TXT": "C:\\work\\my_secret.txt", "C:\\work\\key.txt": "C:\\work\\id_rsa", "C:\\work\\REGION~1.MD": "C:\\work\\region-report.md" },
    symlinks: ["C:\\work\\key.txt"],
  });
  const onWindows = await new AttachmentStore({ platform: "win32", fs: win.fs }).addPaths(["C:\\work\\MY_SEC~1.TXT", "C:\\work\\key.txt", "C:\\work\\REGION~1.MD"], []);
  assert.deepEqual(codes(onWindows), ["attachment_secret_name", "attachment_secret_name", "ok"]);
  assert.deepEqual(win.opened, ["C:\\work\\region-report.md"], "the canonical long path is the one read");
  assert.equal(onWindows[0]!.name, "MY_SEC~1.TXT", "the chip names what the person picked");
  // A different case only (Windows) is the same name: judged once, accepted.
  const cased = fakeFs({ files: { "C:\\work\\Notes.md": "# n\n" }, real: { "C:\\work\\notes.md": "C:\\work\\Notes.md" } });
  assert.deepEqual(codes(await new AttachmentStore({ platform: "win32", fs: cased.fs }).addPaths(["C:\\work\\notes.md"], [])), ["ok"]);
});
