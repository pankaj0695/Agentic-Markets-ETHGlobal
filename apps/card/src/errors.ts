/** A refusal the HTTP layer answers with `status` and `{ error: code, message }`. */
export class JobError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string = code,
  ) {
    super(message);
    this.name = "JobError";
  }
}
