/**
 * A stand-in for Claude and Sarvam, used by the simulator, CI and the e2e
 * suite so the whole WhatsApp pipeline runs with no AI keys and costs
 * nothing. Deterministic and deliberately simple: it reads the fixture
 * messages in fixtures/whatsapp, not real traders' Hinglish. Real reading is
 * the extraction pipeline with Claude (WHATSAPP_FAKE_AI unset and keys set).
 *
 * Voice notes and photos: the fixture file X has its words in X.txt next to
 * it, found by the file's content (the transcriber only sees the bytes).
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Extractor, ExtractorRequest, Transcriber } from "@/extraction/types";
import type { ModelOutput } from "@/extraction/schema";
import type { Classification, Classifier, ClassifyInput } from "./classify";
import type { Assistant, AssistantInput } from "./assistant";
import { FIXTURE_DIR } from "./meta";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

let sidecars: Map<string, string> | null = null;
/** Words of a fixture photo / voice note, by the file's content. */
export function fixtureWords(data: Buffer, dir = path.join(FIXTURE_DIR, "media")): string | null {
  if (!sidecars) {
    sidecars = new Map();
    for (const f of existsSync(dir) ? readdirSync(dir) : []) {
      if (f.endsWith(".txt")) continue;
      try {
        sidecars.set(sha(readFileSync(path.join(dir, f))), readFileSync(path.join(dir, `${f}.txt`), "utf8").trim());
      } catch {
        // No words for this file: reads as nothing.
      }
    }
  }
  return sidecars.get(sha(data)) ?? null;
}

export class FakeTranscriber implements Transcriber {
  async transcribe(audio: { data: Buffer }) {
    const text = fixtureWords(audio.data);
    if (text === null) throw new Error("fake transcriber: not a fixture voice note");
    return { text, languageCode: "hi-IN" };
  }
}

const QUESTION = /\b(pending|baaki|baki|bacha|bakaya|kitna|kitne|how much)\b|बाकी|कितना|बचा/i;
const DISPATCH = /\b(bhej diya|bhej di|bheja|gaya|gya|chala gaya|dispatch(ed)?|sent|challan|bilty|lr)\b|भेज दिया|गया|भेजा/i;
const ORDER = /\b(bhejna|bhejo|bhej do|order|chahiye|chaiye|likh lo|likho)\b|भेजना|भेजो|चाहिए|ऑर्डर/i;
const STOCK_IN = /\b(maal aaya|maal aya|aa gaye|aa gya|aa gaya|aaye|aaya|received|stock in|goods in)\b|आया|आ गए|आ गया/i;
const QTY = /\d/;

export class FakeClassifier implements Classifier {
  async classify(input: ClassifyInput): Promise<Classification> {
    const text = [input.text, input.image ? fixtureWords(input.image.data) : null].filter(Boolean).join("\n");
    if (!text.trim()) return { kind: "unclear", confidence: 0.3, party: null, item: null };
    if (QUESTION.test(text) && /\?|kitna|kitne|how much|कितना/i.test(text)) {
      const party = /(?:^|\s)([\p{L}]+(?:\s[\p{L}]+)?)\s+(?:ka|ke|ki|का|के|की)(?=[\s?.,!]|$)/u.exec(text.replace(/^(kitna|kitne|how much|कितना)\s+(pending|baaki|baki|बाकी)\s+(hai|है)\s+/i, ""));
      const item = /\b([A-Z]?-?\d{3,5})\b/.exec(text);
      const p = party?.[1] && !/^(kitna|pending|baaki|hai|है)$/i.test(party[1]) ? party[1] : null;
      return { kind: "pending_question", confidence: 0.9, party: p, item: p ? null : (item?.[1] ?? null) };
    }
    if (!QTY.test(text)) return { kind: input.image ? "unclear" : "chatter", confidence: 0.8, party: null, item: null };
    if (STOCK_IN.test(text)) return { kind: "stock_in", confidence: 0.9, party: null, item: null };
    if (DISPATCH.test(text)) return { kind: "dispatch", confidence: 0.9, party: null, item: null };
    if (ORDER.test(text) || input.image) return { kind: "order", confidence: 0.9, party: null, item: null };
    return { kind: "unclear", confidence: 0.4, party: null, item: null };
  }
}

const UNITS: Record<string, string> = { pcs: "pcs", pc: "pcs", piece: "pcs", pieces: "pcs", peace: "pcs", nag: "nag", dabba: "dabba", dabbe: "dabba", bora: "bora", than: "thaan", thaan: "thaan", meter: "meter", mtr: "meter", m: "meter" };
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * Reads fixture text: "Sharma ko D-4012 20 pcs bhejna hai, Cotton Poplin 15 meter".
 * A chat correction comes as "Message: …\nRead as: …\nCorrection: 6 pcs": the
 * message is read, then the correction's items replace its lines, or a bare
 * quantity replaces the quantity of a one-line entry.
 */
export class FakeExtractor implements Extractor {
  async extract(req: ExtractorRequest): Promise<ModelOutput> {
    const fix = /^Correction: (.*)$/m.exec(req.text ?? "")?.[1] ?? null;
    if (fix !== null) {
      const message = /^Message: (.*)$/m.exec(req.text ?? "")?.[1] ?? "";
      const base = await this.extract({ ...req, text: message });
      const own = await this.extract({ ...req, text: fix });
      const e = base.entries[0];
      if (!e) return own;
      const lines = own.entries[0]?.lines.length ? own.entries[0].lines : e.lines;
      const q = /(\d+(?:\.\d{1,2})?)\s*([\p{L}]+)?/u.exec(fix);
      if (!own.entries[0]?.lines.length && q && lines.length === 1) lines[0] = { ...lines[0], quantity: Number(q[1]), quantity_as_written: q[0].trim(), unit: q[2] ? (UNITS[q[2].toLowerCase()] ?? lines[0].unit) : lines[0].unit };
      const party = own.entries[0]?.party && own.entries[0].lines.length === 0 && /party/i.test(fix) ? own.entries[0].party : e.party;
      const summary = party ? `${party.as_written}: ${lines.map((l) => `${l.item.as_written} ${l.quantity ?? "?"}`).join(", ")}` : "";
      return { ...base, entries: [{ ...e, party, lines, summary }], summary, summary_full: summary };
    }
    const text = [req.text, req.image ? fixtureWords(req.image.data) : null].filter(Boolean).join("\n");
    const lower = ` ${text.toLowerCase()} `;
    const mention = (s: string, guess: string | null = null) => ({ as_written: s, latin: s, catalog_guess: guess });

    // Party: a catalog name, extra name or first word; else the words before "ko" / "ka maal".
    let party: ModelOutput["entries"][number]["party"] = null;
    for (const p of req.catalog.parties) {
      const hit = [p.name, ...p.aliases, p.name.split(" ")[0]].find((n) => n.length > 2 && lower.includes(` ${n.toLowerCase()}`));
      if (hit) {
        party = mention(hit, null);
        break;
      }
    }
    if (!party) {
      const m = /^\s*([\p{L}]+(?:\s[\p{L}]+)?)\s+(?:ko|ka|ke|को|का)\s/u.exec(text) ?? /^\s*([\p{L}][\p{L} ]+)\n/u.exec(text);
      if (m) party = mention(m[1].trim());
    }

    const lines: ModelOutput["entries"][number]["lines"] = [];
    for (const seg of text.split(/[,;\n]|\s(?:aur|and|और)\s/)) {
      // The longest catalog name in the segment wins, and names under 3 letters
      // never match: a stray "p" in a shared test catalog would swallow "Probe Cloth".
      const hits = req.catalog.items
        .flatMap((i) => [i.name, ...i.aliases])
        .filter((n) => norm(n).length >= 3 && norm(seg).includes(norm(n)))
        .sort((a, b) => norm(b).length - norm(a).length);
      const code = /\b([A-Z]-?\d{3,5})\b/.exec(seg)?.[1];
      // A name the firm doesn't have yet: capitalised words just before a quantity ("Silk Saree 4 pcs").
      const fresh = /(?:^|\s)([A-Z][\p{L}]+(?:\s[A-Z][\p{L}]+)*)\s+\d/u.exec(seg)?.[1];
      const name = hits[0] ?? code ?? (fresh && (!party || !fresh.toLowerCase().includes(party.as_written.toLowerCase())) ? fresh : undefined);
      if (!name) continue;
      const rest = seg.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&"), "i"), " ");
      const q = /(\d+(?:\.\d{1,2})?)\s*([\p{L}]+)?/u.exec(rest);
      const unit = q?.[2] ? (UNITS[q[2].toLowerCase()] ?? null) : null;
      lines.push({ item: mention(name), quantity: q ? Number(q[1]) : null, quantity_as_written: q?.[0]?.trim() ?? null, unit });
    }

    const relevant = !!party || lines.length > 0;
    const transport = /\b(?:via|se|from)\s+([A-Z][\w ]+?(?:roadways|transport|cargo|logistics))\b/i.exec(text)?.[1] ?? null;
    const summary = party ? `${party.as_written}: ${lines.map((l) => `${l.item.as_written} ${l.quantity ?? "?"}`).join(", ")}` : "";
    return {
      is_relevant: relevant,
      language: "hinglish",
      entries: relevant
        ? [
            {
              party,
              lines,
              entry_date: { iso: null, as_written: null },
              promised_date: { iso: null, as_written: null },
              taken_by: null,
              transport,
              lr_number: /\blr\s*(?:no\.?)?\s*(\d+)/i.exec(text)?.[1] ?? null,
              notes: null,
              summary,
            },
          ]
        : [],
      unreadable: [],
      summary,
      summary_full: summary,
    };
  }
}

/**
 * Stands in for the @Godown assistant: answers a party's pending line from
 * the books it was given, a question about the chat with the last thing
 * said, and anything else with "I don't know".
 */
export class FakeAssistant implements Assistant {
  async reply(input: AssistantInput): Promise<string> {
    const q = input.question.toLowerCase();
    const pending = /Pending \(still to send\), per party:\n([\s\S]*?)\n\n/.exec(input.books)?.[1] ?? "";
    const line = pending.split("\n").find((l) => {
      const name = /^- ([^:]+):/.exec(l)?.[1];
      return name && name.split(" ").some((w) => w.length > 2 && q.includes(w.toLowerCase()));
    });
    if (line) return line.replace(/^- /, "");
    if (/(kisne|who|kya bola|what did)/i.test(q)) {
      const last = [...input.history].reverse().find((h) => h.from !== "Godown");
      return last ? `${last.from}: ${last.text}` : "Nothing in the chat yet.";
    }
    return input.lang === "hi" ? "यह Godown में नहीं है।" : "That isn't in Godown.";
  }
}

/** WHATSAPP_FAKE_AI=1, or the simulator with no Anthropic key. */
export function fakeAiWanted(env: Record<string, string | undefined> = process.env) {
  if (env.WHATSAPP_FAKE_AI === "1" || env.WHATSAPP_FAKE_AI === "true") return true;
  if (env.WHATSAPP_FAKE_AI === "0" || env.WHATSAPP_FAKE_AI === "false") return false;
  return env.WHATSAPP_MODE !== "live" && !env.ANTHROPIC_API_KEY;
}
