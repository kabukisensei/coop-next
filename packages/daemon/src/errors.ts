/** An error with the HTTP status the server answers it with, and an optional machine-readable code. */
export class DaemonHttpError extends Error {
  readonly status: number;
  /** Stable reason a client can branch on (`steer_no_turn`, `attachment_secret`, ...); absent on older errors. */
  readonly code: string | undefined;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "DaemonHttpError";
    this.status = status;
    this.code = code;
  }
}
