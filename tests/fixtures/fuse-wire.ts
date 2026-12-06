// A stand-in for the bytes of an Electron binary that carry its fuse wire: some filler, the fuse
// sentinel Electron compiles in, the wire version (1), the wire length, one byte per fuse ('0' off,
// '1' on, 'r' removed), more filler. @electron/fuses reads and flips this exactly as in a real binary.

const SENTINEL = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";

/** The wire Electron 45.6.1 ships (read from the Linux binary): RunAsNode, EnableCookieEncryption, ... WasmTrapHandlers. */
export const ELECTRON_45_WIRE = "101100011";

export function fuseWireFixture(wire: string = ELECTRON_45_WIRE, version = 1): Buffer {
  return Buffer.concat([
    Buffer.from("stand-in binary\0".repeat(64)),
    Buffer.from(SENTINEL, "latin1"),
    Buffer.from([version, wire.length]),
    Buffer.from(wire, "latin1"),
    Buffer.from("\0rest of the binary\0".repeat(64)),
  ]);
}
