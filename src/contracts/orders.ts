/**
 * Request bodies for saving an order or a dispatch, shared by the screens (and
 * the offline outbox) that send them and the route handlers that read them.
 * Plain zod, no server or browser imports, so both sides can use it.
 *
 * These check shape only (which fields, of which type). Rules about values
 * (a real date, not in the future; a quantity with up to 2 decimals; a party of
 * this firm) stay in the ledger service, which answers with its own codes.
 * Unknown fields pass through untouched, so an older or newer screen's entry
 * (outbox items can wait days and cross deploys) is read as before.
 */
import { z } from "zod";

const optText = z.string().nullish();

export const EntryLine = z.looseObject({
  itemId: z.string().min(1),
  /** As typed ("12.5"); numbers are accepted too. */
  quantity: z.union([z.string(), z.number()]),
  /** Packing unit as said; null or missing = the item's own unit. */
  unit: optText,
  /** Dispatch lines picked from an open order line. */
  orderLineId: z.string().optional(),
});

const entry = {
  /** Unique per entry; sending the same one again never saves twice. */
  entryCaptureId: z.string().min(1),
  /** The photo / voice / text capture this came from, if any. */
  captureId: optText,
  inputMethod: z.enum(["photo", "voice", "text", "form"]),
  partyId: z.string().min(1),
  date: z.string().min(1),
  notes: optText,
  sourceAttachmentId: optText,
  sourceText: optText,
  applyUnmatched: z.boolean().optional(),
  /** Picked suggestions with what was written/said, learnt as extra names (checked where used). */
  learn: z.unknown().optional(),
  lines: z.array(EntryLine).min(1),
};

export const OrderCreate = z.looseObject({ ...entry, promisedDate: optText });

export const DispatchCreate = z.looseObject({
  ...entry,
  takenBy: optText,
  transport: optText,
  lrNumber: optText,
  parcelPhotoId: optText,
});

/** What a screen sends. */
export type OrderCreateInput = z.input<typeof OrderCreate>;
export type DispatchCreateInput = z.input<typeof DispatchCreate>;
/** What a route handler gets after checking. */
export type OrderCreateBody = z.output<typeof OrderCreate>;
export type DispatchCreateBody = z.output<typeof DispatchCreate>;
