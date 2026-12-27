// A wallet-side refusal with extra wire fields next to `error`.
export class TriggerUserError extends Error {
  constructor(
    code: string,
    readonly details: Readonly<Record<string, string | number>>,
  ) {
    super(code)
  }
}
