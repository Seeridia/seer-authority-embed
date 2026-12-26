/** A correlation id is only for routing UI notifications. It is never an authorization grant. */
export type PopupResult =
  | { status: "signed-in" | "cancelled" | "denied" | "unavailable" }
  | { status: "review"; reference: string };

export function validAttempt(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}
export function channelName(attempt: string) {
  if (!validAttempt(attempt)) throw new TypeError("Invalid popup id");
  return `seer:login:${attempt}`;
}
export function parseResult(input: unknown): PopupResult | null {
  if (!input || typeof input !== "object" || !("status" in input)) return null;
  const { status } = input;
  if (
    status === "review" &&
    "reference" in input &&
    typeof input.reference === "string" &&
    /^[a-zA-Z0-9_.:-]{1,128}$/.test(input.reference)
  ) {
    return { status, reference: input.reference };
  }
  if (
    status === "signed-in" ||
    status === "cancelled" ||
    status === "denied" ||
    status === "unavailable"
  )
    return { status };
  return null;
}
