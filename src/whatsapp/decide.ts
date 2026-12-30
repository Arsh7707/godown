/**
 * Approving or rejecting a draft by replying to its message in the group.
 *
 * Deliberately strict: the reply must quote a message that has a pending
 * draft (checked by the caller), and its whole text must be an approval
 * phrase ("ok", "haan ji", "theek hai", 👍). "ok but 40 not 30" approves
 * nothing. A short reply that starts with a "no" word rejects ("nahi, galat
 * party"); one with numbers or more to say is a correction ("nahi, 6 pcs"),
 * which the caller reads again (see readback.ts).
 */
const APPROVE = new Set([
  "ok", "okay", "okk", "okey", "k", "haan", "han", "ha", "haa", "haanji", "ji", "jee", "yes", "y", "yup",
  "theek", "thik", "theekhai", "thikhai", "theekh", "sahi", "sahihai", "done", "approve", "approved", "confirm", "confirmed",
  "save", "savekaro", "kardo", "karo", "chalega", "badhiya", "perfect",
  "हाँ", "हां", "हा", "जी", "हाँजी", "हांजी", "ठीक", "ठीकहै", "सही", "सहीहै", "करदो", "ओके",
  "✅", "👍", "👌", "✔️", "✔",
]);
/** Words that can sit around an approval without changing it. */
const FILLER = new Set(["hai", "he", "h", "ji", "bhai", "sir", "please", "pls", "hai.", "है", "जी", "भाई"]);
const REJECT = new Set(["nahi", "nahin", "nai", "na", "no", "galat", "reject", "rejected", "cancel", "mat", "wrong", "नहीं", "नही", "ना", "गलत", "रद्द", "❌", "👎", "✖️"]);

export type Decision = { action: "approve" } | { action: "reject"; reason: string } | null;

function tokens(text: string): string[] {
  return text
    .normalize("NFC")
    .toLowerCase()
    // Keep letters, marks, digits and the approval emoji; everything else splits words.
    .replace(/[^\p{L}\p{M}\p{N}✅👍👌✔❌👎✖️️]+/gu, " ")
    .split(" ")
    .filter(Boolean);
}

export function parseDecision(text: string | null | undefined): Decision {
  const words = tokens(text ?? "");
  if (!words.length || words.length > 5) return null;
  if (REJECT.has(words[0])) return /\d/.test(text ?? "") || words.length > 4 ? null : { action: "reject", reason: (text ?? "").trim() };
  // "theek hai", "haan ji", "ok 👍": join pairs too, so "theek hai" = "theekhai".
  const joined = words.join("");
  if (APPROVE.has(joined)) return { action: "approve" };
  const rest = words.filter((w) => !FILLER.has(w));
  if (rest.length && rest.every((w) => APPROVE.has(w))) return { action: "approve" };
  return null;
}

/** Messages that are plainly not business, decided without any AI call (and so free). */
const CHATTER = new Set([
  ...APPROVE, ...FILLER,
  "gm", "goodmorning", "good", "morning", "night", "gn", "goodnight", "hi", "hello", "hey", "namaste", "namaskar", "ram", "jai", "shri", "krishna",
  "thanks", "thank", "you", "thankyou", "thx", "ty", "shukriya", "dhanyavaad", "dhanyawad", "welcome", "acha", "achha", "accha", "hmm", "hm", "lol", "nice",
  "नमस्ते", "राम", "जय", "श्री", "धन्यवाद", "शुक्रिया", "अच्छा", "सुप्रभात",
  "🙏", "😊", "😂", "❤️", "🌹", "🌞",
]);

export function obviousChatter(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  if (!t) return true;
  if (/\d/.test(t)) return false;
  // Only emoji / punctuation.
  if (!/[\p{L}\p{N}]/u.test(t)) return true;
  const words = tokens(t);
  return words.length <= 4 && words.every((w) => CHATTER.has(w));
}
