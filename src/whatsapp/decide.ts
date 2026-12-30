/**
 * Approving or rejecting a draft by replying to its message in the group.
 *
 * Deliberately strict: the reply must quote a message that has a pending
 * draft (checked by the caller), and its whole text must be an approval
 * phrase ("ok", "haan ji", "theek hai", 👍). "ok but 40 not 30" approves
 * nothing. A bare "no" rejects ("nahi", "galat hai", "rehne do"); one that
 * says anything more is a correction ("nahi, 6 pcs", "nahi, party Mehta
 * hai"), which the caller reads again (see readback.ts).
 */
const APPROVE = new Set([
  "ok", "okay", "okk", "okey", "k", "haan", "han", "ha", "haa", "haanji", "ji", "jee", "yes", "y", "yup",
  "theek", "thik", "theekhai", "thikhai", "theekh", "sahi", "sahihai", "done", "approve", "approved", "confirm", "confirmed",
  "save", "savekaro", "kardo", "karo", "chalega", "badhiya", "perfect",
  "हाँ", "हां", "हा", "जी", "हाँजी", "हांजी", "ठीक", "ठीकहै", "सही", "सहीहै", "करदो", "ओके",
  // Punjabi, romanised and Gurmukhi. Two-word forms are written joined.
  "hanji", "hanjii", "hnji", "aaho", "theekaa", "thikaa", "theekae", "thikae", "sahiaa",
  "ਹਾਂ", "ਜੀ", "ਹਾਂਜੀ", "ਆਹੋ", "ਠੀਕ", "ਠੀਕਆ", "ਠੀਕਹੈ", "ਠੀਕਏ", "ਸਹੀ", "ਸਹੀਆ", "ਸਹੀਹੈ",
  "✅", "👍", "👌", "✔️", "✔",
]);
/** Words that can sit around an approval without changing it. */
const FILLER = new Set(["hai", "he", "h", "ji", "bhai", "sir", "please", "pls", "hai.", "है", "जी", "भाई", "ਜੀ"]);
const REJECT = new Set(["nahi", "nahin", "nai", "na", "no", "galat", "reject", "rejected", "cancel", "mat", "wrong", "नहीं", "नही", "ना", "गलत", "रद्द", "ਨਹੀਂ", "ਨਹੀ", "ਨਾ", "ਗਲਤ", "ਗ\u0a3cਲਤ", "ਰੱਦ", "❌", "👎", "✖️"]);
/** Also turn a reply down, with the words below: "rehne do", "don't save". */
const NEGATE = new Set([...REJECT, "rehne", "rahne", "rehan", "रहने", "ਰਹਿਣ", "don", "dont", "not"]);
/** Words that can go with a "no" without saying what would be right instead. Any other word makes it a correction. */
const REJECT_TAIL = new Set([
  ...FILLER,
  "ye", "yeh", "eh", "ih", "this", "it", "is", "that", "t", "bilkul", "aa", "ae",
  "save", "order", "entry", "party", "item", "karo", "karna", "kar", "karein", "karni", "de", "dena", "chahiye", "chaida", "chahida",
  "ये", "यह", "करो", "करें", "करना", "चाहिए", "ਇਹ", "ਆ", "ਹੈ", "ਕਰੋ", "ਦੇ", "ਚਾਹੀਦਾ",
]);
/** "do" is also "two": it only goes with "rehne do", "kar do". */
const DO_AFTER = new Set(["rehne", "rahne", "kar", "रहने", "कर"]);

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
  const bare = words.every((w, i) => NEGATE.has(w) || REJECT_TAIL.has(w) || ((w === "do" || w === "दो") && DO_AFTER.has(words[i - 1])) || (w === "do" && words[i + 1] === "not"));
  if (bare && words.some((w) => NEGATE.has(w))) return { action: "reject", reason: (text ?? "").trim() };
  // "theek hai", "haan ji", "ok 👍": join pairs too, so "theek hai" = "theekhai".
  const joined = words.join("");
  if (APPROVE.has(joined)) return { action: "approve" };
  const rest = words.filter((w) => !FILLER.has(w));
  if (rest.length && (APPROVE.has(rest.join("")) || rest.every((w) => APPROVE.has(w)))) return { action: "approve" };
  return null;
}

/** Messages that are plainly not business, decided without any AI call (and so free). */
const CHATTER = new Set([
  ...APPROVE, ...FILLER,
  "gm", "goodmorning", "good", "morning", "night", "gn", "goodnight", "hi", "hello", "hey", "namaste", "namaskar", "ram", "jai", "shri", "krishna",
  "thanks", "thank", "you", "thankyou", "thx", "ty", "shukriya", "dhanyavaad", "dhanyawad", "welcome", "acha", "achha", "accha", "hmm", "hm", "lol", "nice",
  "नमस्ते", "राम", "जय", "श्री", "धन्यवाद", "शुक्रिया", "अच्छा", "सुप्रभात",
  "ssa",
  "🙏", "😊", "😂", "❤️", "🌹", "🌞",
]);
/** "Sat sri akal", matched as a whole: "sat" alone is also the number seven. */
const GREETING = /(?<=^| )(sat (sri|shri) akaa?l|ਸਤਿ ਸ\u0a3c?੍ਰੀ ਅਕਾਲ)(?= |$)/g;

export function obviousChatter(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  if (!t) return true;
  if (/\d/.test(t)) return false;
  // Only emoji / punctuation.
  if (!/[\p{L}\p{N}]/u.test(t)) return true;
  const words = tokens(tokens(t).join(" ").replace(GREETING, " "));
  return words.length <= 4 && words.every((w) => CHATTER.has(w));
}
