import { en, type Messages } from "./en";
import { hi } from "./hi";

export type { Messages };

/**
 * UI text in English and Hindi. Keep strings short: they sit on big buttons
 * on small phones. Hindi uses everyday business words (ऑर्डर, माल, पार्टी).
 */
export type Lang = "hi" | "en";

const all: Record<Lang, Messages> = { en, hi };

export function messages(lang: Lang | string | null | undefined): Messages {
  return all[lang === "en" ? "en" : "hi"];
}
