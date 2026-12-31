/**
 * What kind of group message is this? Order, dispatch, a question about
 * what is pending, chatter, or a business message that isn't clear.
 *
 * A cheap model call (the simple model for text, the photo model for slip
 * photos). The reading itself is the existing extraction pipeline.
 */
import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import type { ClaudeModel } from "@/extraction/claude";

export const Classification = z.object({
  kind: z.enum(["order", "dispatch", "stock_in", "pending_question", "chatter", "unclear"]),
  confidence: z.number().describe("0 to 1: how sure you are of the kind"),
  party: z.string().nullable().describe("For a pending question: the party (customer) asked about, as written; else null"),
  item: z.string().nullable().describe("For a pending question: the item asked about, as written; else null"),
});
export type Classification = z.infer<typeof Classification>;

export interface ClassifyInput {
  text: string | null;
  image?: { data: Buffer; mimeType: string } | null;
  fromVoice: boolean;
}

export interface Classifier {
  classify(input: ClassifyInput, signal: AbortSignal): Promise<Classification>;
}

export const CLASSIFY_PROMPT = `You sort messages posted in the WhatsApp group of a small Indian textile wholesaler or manufacturer. The group is the owner, staff and the business's assistant. Messages are in Hindi, Punjabi, English or a mix (Hinglish), in any script, often terse. Some are voice-note transcripts or photos of handwritten slips and printed challans.

kind:
- "order": a customer (party) ordering or asking for goods: party plus items/quantities to be sent ("Sharma ko 20 piece 4012 bhejna hai", a slip listing a party's requirement).
- "dispatch": goods that were sent or handed over to a party ("Sharma ka maal gaya, 20 piece, VRL se", a challan, a bilty/LR).
- "stock_in": goods that CAME IN to the business's own godown, with items and quantities, and no customer party ("maal aaya: 4012 50 piece", "aaj 3 bora Crown aaye", "factory se 200 pcs aa gaye", a supplier's challan or bill for goods received).
- "pending_question": someone asking how much is still to be sent / pending / baaki, for a party, an item, or overall ("kitna pending hai Sharma ka?", "4012 kitna baaki hai", "aaj kya bhejna hai?"). Put the party and item asked about, as written, in party and item.
- "chatter": greetings, thanks, jokes, forwards, personal talk, "ok", talk not about an order, dispatch or pending goods.
- "unclear": about the business (goods, parties, payments, stock, rates) but not clearly an order, dispatch or pending question, or you cannot tell which.

A photo of a slip with a party and items is an order unless it says sent/dispatched/challan/bilty/LR. When unsure between order and dispatch, choose "unclear". Goods going OUT to a party are a dispatch; goods coming IN with no party to send to are stock_in. Never guess a party or item that isn't there.`;

export class ClaudeClassifier implements Classifier {
  constructor(private models: { simple: ClaudeModel; complex: ClaudeModel }) {}

  async classify(input: ClassifyInput, signal: AbortSignal): Promise<Classification> {
    const content: Anthropic.ContentBlockParam[] = [];
    if (input.image) {
      content.push({ type: "image", source: { type: "base64", media_type: input.image.mimeType as "image/jpeg", data: input.image.data.toString("base64") } });
    }
    content.push({ type: "text", text: input.text ? `${input.fromVoice ? "Voice note transcript" : "Message"}:\n${input.text}` : "A photo was posted with no text." });
    // Photos are never read by the simple model (it invents numbers on handwriting).
    return (input.image ? this.models.complex : this.models.simple).json(Classification, CLASSIFY_PROMPT, content, signal);
  }
}
