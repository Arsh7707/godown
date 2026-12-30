import type { FailureReason } from "./types";

// Provider messages and response bodies may echo the entire order or transcript.
export function logReadFailure(input: "voice" | "photo" | "text" | "order change", failure: { reason: FailureReason }) {
  console.warn(`[read] ${input} not read (${failure.reason})`);
}
