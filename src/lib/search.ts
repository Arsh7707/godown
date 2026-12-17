/**
 * Search for list screens: finds a name however it is typed (शर्मा, Sharma,
 * sarma), while it is still being typed, and through small spelling mistakes.
 *
 * Three steps, each looser than the last:
 *  1. the letters typed appear in a name;
 *  2. every word typed sounds like the start of a word in the names;
 *  3. only if nothing was found: same consonants (फेमस / Famous) or a typo.
 *
 * Numbers are never guessed: 4013 must not bring up D-4012.
 */
import { jaroWinkler, outline, sound } from "@/extraction/matcher";
import { toLatin } from "./translit";

const norm = (s: string) => toLatin(s).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "");
const plain = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "");
const words = (s: string) => s.split(" ").filter(Boolean);
const isNumber = (w: string) => /\d/.test(w);

/** A typo must still be this close to a word of the name. */
const CLOSE = 0.88;

export function searchList<T>(list: readonly T[], query: string, namesOf: (row: T) => (string | null | undefined)[]): T[] {
  const q = plain(query);
  if (!q) return [...list];
  const rows = list.map((row) => ({ row, names: namesOf(row).filter((s): s is string => !!s) }));
  const latin = norm(query);

  const heard = words(sound(query));
  // One or two Latin letters say too little about the sound; a Hindi letter already carries its vowel.
  const useSound = heard.length > 0 && (q.length >= 3 || latin !== q);
  const startsLike = (key: (s: string) => string, typed: string[]) => (names: string[]) => {
    const have = names.flatMap((n) => words(key(n)));
    return typed.every((w) => have.some((h) => h.startsWith(w)));
  };
  const soundsLike = startsLike(sound, heard);
  const found = rows.filter(({ names }) => names.some((n) => plain(n).includes(q) || norm(n).includes(latin)) || (useSound && soundsLike(names)));
  if (found.length || q.length < 3) return found.map((r) => r.row);

  const bones = words(outline(query));
  const sameBones = bones.length > 0 && bones.every((w) => w.length >= 2) ? startsLike(outline, bones) : () => false;
  const close = (names: string[]) => {
    const have = names.flatMap((n) => words(sound(n)));
    return heard.length > 0 && heard.every((w) => have.some((h) => (isNumber(w) || isNumber(h) ? h === w : w.length >= 3 && jaroWinkler(w, h) >= CLOSE)));
  };
  return rows.filter(({ names }) => sameBones(names) || close(names)).map((r) => r.row);
}
