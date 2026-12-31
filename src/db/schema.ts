/**
 * Order Book schema.
 *
 * Ledger tables are append-only. An entity (order, dispatch) has a stable
 * header row plus numbered revisions; the highest revision is current.
 * Corrections and cancellations insert a new revision and never update or
 * delete earlier rows. Balances are computed from the current revisions and
 * allocations, never stored.
 *
 * Every table carries company_id.
 */
import { sql } from "drizzle-orm";
import {
  pgTable,
  pgEnum,
  uuid,
  text,
  timestamp,
  date,
  integer,
  numeric,
  boolean,
  jsonb,
  uniqueIndex,
  index,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

export const roleEnum = pgEnum("role", ["owner", "staff", "viewer"]);
export const languageEnum = pgEnum("language", ["hi", "en"]);
export const channelEnum = pgEnum("channel", ["app", "whatsapp"]);
export const inputMethodEnum = pgEnum("input_method", ["photo", "voice", "text", "form"]);
export const orderStatusEnum = pgEnum("order_status", ["open", "cancelled"]);
export const dispatchStatusEnum = pgEnum("dispatch_status", ["active", "cancelled"]);
export const attachmentKindEnum = pgEnum("attachment_kind", ["slip_photo", "voice_note", "parcel_photo"]);

const id = () => uuid("id").primaryKey().defaultRandom();
const companyId = () =>
  uuid("company_id")
    .notNull()
    .references(() => companies.id);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const createdBy = () =>
  uuid("created_by")
    .notNull()
    .references(() => users.id);
/** Quantities: up to 2 decimal places (meters of cloth), handled as integer hundredths in code. */
const quantity = () => numeric("quantity", { precision: 12, scale: 2 }).notNull();

// ---------------------------------------------------------------- tenants & users

export const companies = pgTable("companies", {
  id: id(),
  name: text("name").notNull(),
  city: text("city"),
  /** Indian state / UT name (see lib/india.ts). */
  state: text("state"),
  /**
   * Shared godown: this firm uses the items and stock of that firm instead of
   * its own. Null = own items and stock. Always points at a firm that has
   * its own stock (no chains).
   */
  stockCompanyId: uuid("stock_company_id").references((): AnyPgColumn => companies.id),
  // For bills: shown at the top, and the GSTIN decides CGST+SGST vs IGST (with `state`).
  gstin: text("gstin"),
  address: text("address"),
  phone: text("phone"),
  email: text("email"),
  /** Bank and UPI details printed on bills so parties know where to pay. */
  bankName: text("bank_name"),
  bankAccount: text("bank_account"),
  bankIfsc: text("bank_ifsc"),
  upiId: text("upi_id"),
  /** Bill numbers start with this, e.g. "SGT" → SGT/25-26/0001. */
  billPrefix: text("bill_prefix"),
  createdAt: createdAt(),
});

export const users = pgTable(
  "users",
  {
    id: id(),
    companyId: companyId(),
    /** E.164, e.g. +919812345678. The phone number is the identity. */
    phone: text("phone").notNull(),
    name: text("name").notNull(),
    role: roleEnum("role").notNull(),
    language: languageEnum("language").notNull().default("hi"),
    active: boolean("active").notNull().default(true),
    city: text("city"),
    state: text("state"),
    /** Gets the daily "maal add kiya?" reminder. */
    stockKeeper: boolean("stock_keeper").notNull().default(false),
    /** Staff who can make bills (owners always can). */
    supervisor: boolean("supervisor").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("users_company_phone_uq").on(t.companyId, t.phone), index("users_phone_idx").on(t.phone)],
);

// ---------------------------------------------------------------- master data

export const parties = pgTable(
  "parties",
  {
    id: id(),
    companyId: companyId(),
    name: text("name").notNull(),
    phone: text("phone"),
    city: text("city"),
    state: text("state"),
    /** "gstin" | "aadhaar" | null. Aadhaar is stored in full but only shown masked (owners can reveal). */
    taxIdType: text("tax_id_type"),
    taxId: text("tax_id"),
    /** Billing address, printed on bills. */
    address: text("address"),
    active: boolean("active").notNull().default(true),
    createdBy: createdBy(),
    createdAt: createdAt(),
  },
  (t) => [
    index("parties_company_idx").on(t.companyId),
    // A GSTIN belongs to one business; Aadhaar may repeat (one person, two shops).
    uniqueIndex("parties_company_gstin_uq").on(t.companyId, t.taxId).where(sql`${t.taxIdType} = 'gstin'`),
  ],
);

export const partyAliases = pgTable(
  "party_aliases",
  {
    id: id(),
    companyId: companyId(),
    partyId: uuid("party_id")
      .notNull()
      .references(() => parties.id),
    alias: text("alias").notNull(),
    normalized: text("normalized").notNull(),
    createdBy: createdBy(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("party_aliases_company_norm_uq").on(t.companyId, t.normalized)],
);

export const items = pgTable(
  "items",
  {
    id: id(),
    companyId: companyId(),
    name: text("name").notNull(),
    /** One unit per item: pcs, meter, thaan, kg, ... */
    unit: text("unit").notNull(),
    /** Colours/sizes: each variant is its own item ("Vistara · Red") grouped by product ("Vistara"). */
    product: text("product"),
    variant: text("variant"),
    /** Low-stock alert when FREE stock (in stock − owed to pending orders) drops to this. */
    lowStockLevel: numeric("low_stock_level", { precision: 12, scale: 2 }).notNull().default("10"),
    /** For GST bills: HSN code and GST rate in percent (textiles are mostly 5). */
    hsn: text("hsn"),
    gstRate: numeric("gst_rate", { precision: 5, scale: 2 }),
    active: boolean("active").notNull().default(true),
    createdBy: createdBy(),
    createdAt: createdAt(),
  },
  (t) => [index("items_company_idx").on(t.companyId)],
);

export const itemAliases = pgTable(
  "item_aliases",
  {
    id: id(),
    companyId: companyId(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => items.id),
    alias: text("alias").notNull(),
    normalized: text("normalized").notNull(),
    createdBy: createdBy(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("item_aliases_company_norm_uq").on(t.companyId, t.normalized)],
);

// ---------------------------------------------------------------- attachments

export const attachments = pgTable(
  "attachments",
  {
    id: id(),
    companyId: companyId(),
    /** Client-generated id per capture; makes uploads idempotent. */
    captureId: text("capture_id").notNull(),
    kind: attachmentKindEnum("kind").notNull(),
    storageKey: text("storage_key").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdBy: createdBy(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("attachments_company_capture_kind_uq").on(t.companyId, t.captureId, t.kind)],
);

// ---------------------------------------------------------------- orders

export const orders = pgTable(
  "orders",
  {
    id: id(),
    companyId: companyId(),
    /** Client-generated capture id or WhatsApp message id. */
    captureId: text("capture_id").notNull(),
    createdBy: createdBy(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("orders_company_capture_uq").on(t.companyId, t.captureId)],
);

export const orderRevisions = pgTable(
  "order_revisions",
  {
    id: id(),
    companyId: companyId(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    rev: integer("rev").notNull(),
    partyId: uuid("party_id")
      .notNull()
      .references(() => parties.id),
    orderDate: date("order_date").notNull(),
    promisedDate: date("promised_date"),
    notes: text("notes"),
    status: orderStatusEnum("status").notNull(),
    channel: channelEnum("channel").notNull(),
    inputMethod: inputMethodEnum("input_method").notNull(),
    sourceAttachmentId: uuid("source_attachment_id").references(() => attachments.id),
    sourceText: text("source_text"),
    /** Why this revision exists (correction note, cancellation reason). */
    reason: text("reason"),
    createdBy: createdBy(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("order_revisions_order_rev_uq").on(t.orderId, t.rev),
    index("order_revisions_company_party_idx").on(t.companyId, t.partyId),
    index("order_revisions_company_order_rev_idx").on(t.companyId, t.orderId, t.rev.desc()),
    index("order_revisions_company_date_idx").on(t.companyId, t.orderDate),
  ],
);

/** Stable identity of an order line across revisions; dispatches allocate against it. */
export const orderLines = pgTable(
  "order_lines",
  {
    id: id(),
    companyId: companyId(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    lineNo: integer("line_no").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("order_lines_order_line_no_uq").on(t.orderId, t.lineNo)],
);

/** Snapshot of each line as of one order revision. A line absent from the current snapshot is removed. */
export const orderLineVersions = pgTable(
  "order_line_versions",
  {
    id: id(),
    companyId: companyId(),
    orderRevisionId: uuid("order_revision_id")
      .notNull()
      .references(() => orderRevisions.id),
    orderLineId: uuid("order_line_id")
      .notNull()
      .references(() => orderLines.id),
    itemId: uuid("item_id")
      .notNull()
      .references(() => items.id),
    quantity: quantity(),
    /** Packing unit as said (nag, dabba, bora…); null = the item's own unit. No conversion. */
    unit: text("unit"),
  },
  (t) => [uniqueIndex("order_line_versions_rev_line_uq").on(t.orderRevisionId, t.orderLineId), index("order_line_versions_order_line_idx").on(t.orderLineId)],
);

// ---------------------------------------------------------------- dispatches

export const dispatches = pgTable(
  "dispatches",
  {
    id: id(),
    companyId: companyId(),
    captureId: text("capture_id").notNull(),
    createdBy: createdBy(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("dispatches_company_capture_uq").on(t.companyId, t.captureId)],
);

export const dispatchRevisions = pgTable(
  "dispatch_revisions",
  {
    id: id(),
    companyId: companyId(),
    dispatchId: uuid("dispatch_id")
      .notNull()
      .references(() => dispatches.id),
    rev: integer("rev").notNull(),
    partyId: uuid("party_id")
      .notNull()
      .references(() => parties.id),
    dispatchDate: date("dispatch_date").notNull(),
    takenBy: text("taken_by"),
    transport: text("transport"),
    lrNumber: text("lr_number"),
    parcelPhotoId: uuid("parcel_photo_id").references(() => attachments.id),
    notes: text("notes"),
    status: dispatchStatusEnum("status").notNull(),
    channel: channelEnum("channel").notNull(),
    inputMethod: inputMethodEnum("input_method").notNull(),
    sourceAttachmentId: uuid("source_attachment_id").references(() => attachments.id),
    sourceText: text("source_text"),
    reason: text("reason"),
    createdBy: createdBy(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("dispatch_revisions_dispatch_rev_uq").on(t.dispatchId, t.rev),
    index("dispatch_revisions_company_party_idx").on(t.companyId, t.partyId),
    index("dispatch_revisions_company_dispatch_rev_idx").on(t.companyId, t.dispatchId, t.rev.desc()),
    index("dispatch_revisions_company_date_idx").on(t.companyId, t.dispatchDate),
  ],
);

/** Lines belong to one dispatch revision. A correction writes a new revision with new lines. */
export const dispatchLines = pgTable(
  "dispatch_lines",
  {
    id: id(),
    companyId: companyId(),
    dispatchRevisionId: uuid("dispatch_revision_id")
      .notNull()
      .references(() => dispatchRevisions.id),
    itemId: uuid("item_id")
      .notNull()
      .references(() => items.id),
    quantity: quantity(),
    /** Packing unit as said; null = the item's own unit. Allocated only to order lines in the same unit. */
    unit: text("unit"),
  },
  (t) => [index("dispatch_lines_revision_idx").on(t.dispatchRevisionId)],
);

/**
 * Quantity of a dispatch line applied to an order line. Only allocations on
 * the current, active revision of a dispatch count. Whatever part of a
 * dispatch line is not allocated is "unmatched".
 */
export const allocations = pgTable(
  "allocations",
  {
    id: id(),
    companyId: companyId(),
    dispatchLineId: uuid("dispatch_line_id")
      .notNull()
      .references(() => dispatchLines.id),
    orderLineId: uuid("order_line_id")
      .notNull()
      .references(() => orderLines.id),
    quantity: quantity(),
    createdBy: createdBy(),
    createdAt: createdAt(),
  },
  (t) => [index("allocations_dispatch_line_idx").on(t.dispatchLineId), index("allocations_order_line_idx").on(t.orderLineId)],
);

// ---------------------------------------------------------------- audit

export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    companyId: companyId(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    /** e.g. order.create, order.correct, order.cancel, dispatch.create, party.update */
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: uuid("entity_id").notNull(),
    details: jsonb("details").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("audit_log_company_created_idx").on(t.companyId, t.createdAt)],
);

// ---------------------------------------------------------------- auth

/** Shared across server instances. Keys are HMACs of the route, dimension and identity. */
export const otpLimits = pgTable(
  "otp_limits",
  {
    key: text("key").primaryKey(),
    hits: integer("hits").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("otp_limits_expiry_idx").on(t.expiresAt)],
).enableRLS();

/** One-time login codes. Codes are stored hashed. */
export const otpChallenges = pgTable(
  "otp_challenges",
  {
    id: id(),
    phone: text("phone").notNull(),
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("otp_challenges_phone_created_idx").on(t.phone, t.createdAt)],
);

/** Logged-in devices. The cookie holds a random token; only its hash is stored. */
export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    tokenHash: text("token_hash").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    companyId: companyId(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("sessions_token_hash_uq").on(t.tokenHash), index("sessions_user_idx").on(t.userId)],
);

// ---------------------------------------------------------------- captures & AI usage

export const captureKindEnum = pgEnum("capture_kind", ["order", "dispatch", "stock"]);
export const captureStatusEnum = pgEnum("capture_status", ["extracted", "failed", "confirmed", "discarded"]);

/**
 * One photo / voice note / typed message sent for reading, keyed by the
 * client's capture id. Makes extraction idempotent (a retry returns the
 * stored result instead of paying for the AI again) and keeps what was
 * captured even when reading fails.
 */
export const captures = pgTable(
  "captures",
  {
    id: id(),
    companyId: companyId(),
    captureId: text("capture_id").notNull(),
    kind: captureKindEnum("kind").notNull(),
    channel: channelEnum("channel").notNull(),
    inputMethod: inputMethodEnum("input_method").notNull(),
    text: text("text"),
    imageAttachmentId: uuid("image_attachment_id").references(() => attachments.id),
    audioAttachmentId: uuid("audio_attachment_id").references(() => attachments.id),
    status: captureStatusEnum("status").notNull(),
    /** The ExtractionResult shown to the user. */
    result: jsonb("result"),
    createdBy: createdBy(),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("captures_company_capture_uq").on(t.companyId, t.captureId)],
);

/** What each company's AI and speech-to-text calls cost, for pricing and limits. */
export const aiUsage = pgTable(
  "ai_usage",
  {
    id: id(),
    companyId: companyId(),
    userId: uuid("user_id").references(() => users.id),
    captureId: text("capture_id"),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    audioSeconds: numeric("audio_seconds", { precision: 10, scale: 2 }),
    /** Estimated cost in millionths of a US dollar. */
    costMicroUsd: integer("cost_micro_usd").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("ai_usage_company_created_idx").on(t.companyId, t.createdAt)],
);

// ---------------------------------------------------------------- stock

export const stockKindEnum = pgEnum("stock_kind", ["receipt", "count", "adjustment", "reversal"]);

/**
 * Append-only stock movements. In stock = sum(quantity) − dispatched (from the
 * dispatch ledger). A count stores what was counted and the difference it
 * made; a reversal undoes an earlier movement. Lines entered together share a
 * batch id.
 */
export const stockMovements = pgTable(
  "stock_movements",
  {
    id: id(),
    companyId: companyId(),
    batchId: uuid("batch_id").notNull(),
    /** Client id per line; makes saving idempotent. */
    captureId: text("capture_id").notNull(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => items.id),
    kind: stockKindEnum("kind").notNull(),
    /** Signed change to stock. */
    quantity: numeric("quantity", { precision: 12, scale: 2 }).notNull(),
    /** Packing unit; null = the item's own unit. Stock is counted per unit. */
    unit: text("unit"),
    /** For counts: the number counted. */
    counted: numeric("counted", { precision: 12, scale: 2 }),
    /** For counts: when the stock was counted, if the phone said. It may reach the server much later. */
    countedAt: timestamp("counted_at", { withTimezone: true }),
    entryDate: date("entry_date").notNull(),
    reason: text("reason"),
    reversesId: uuid("reverses_id"),
    channel: channelEnum("channel").notNull(),
    inputMethod: inputMethodEnum("input_method").notNull(),
    sourceAttachmentId: uuid("source_attachment_id").references(() => attachments.id),
    sourceText: text("source_text"),
    createdBy: createdBy(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("stock_movements_company_capture_uq").on(t.companyId, t.captureId),
    index("stock_movements_company_item_idx").on(t.companyId, t.itemId),
    index("stock_movements_batch_idx").on(t.batchId),
  ],
);

/** A phone that agreed to get reminders (Web Push). One row per browser/install. */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: id(),
    companyId: companyId(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("push_subscriptions_endpoint_uq").on(t.endpoint), index("push_subscriptions_user_idx").on(t.userId)],
);

/** Last known low/OK state per item and unit, so a low-stock alert fires once when it crosses, not on every save. */
export const stockAlertState = pgTable(
  "stock_alert_state",
  {
    companyId: companyId(),
    /** unitKey(itemId, unit) */
    key: text("key").notNull(),
    low: boolean("low").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("stock_alert_state_company_key_uq").on(t.companyId, t.key)],
);

// ---------------------------------------------------------------- bills

export const billKindEnum = pgEnum("bill_kind", ["gst", "kacha"]);
export const billStatusEnum = pgEnum("bill_status", ["active", "cancelled"]);

/** One bill per dispatch (for now). Like orders, a stable header plus append-only revisions. */
export const bills = pgTable(
  "bills",
  {
    id: id(),
    companyId: companyId(),
    dispatchId: uuid("dispatch_id")
      .notNull()
      .references(() => dispatches.id),
    /** Unguessable, for the link sent to the party (no login needed to view). */
    shareToken: text("share_token").notNull(),
    createdBy: createdBy(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("bills_company_dispatch_uq").on(t.companyId, t.dispatchId), uniqueIndex("bills_share_token_uq").on(t.shareToken)],
);

/**
 * A bill as saved: the seller and buyer details are copied in, so later
 * profile changes don't alter a bill already given. A new revision keeps
 * the number unless the kind changes (GST and kacha are separate series).
 */
export const billRevisions = pgTable(
  "bill_revisions",
  {
    id: id(),
    companyId: companyId(),
    billId: uuid("bill_id")
      .notNull()
      .references(() => bills.id),
    rev: integer("rev").notNull(),
    kind: billKindEnum("kind").notNull(),
    number: text("number").notNull(),
    billDate: date("bill_date").notNull(),
    partyId: uuid("party_id")
      .notNull()
      .references(() => parties.id),
    /** { name, address, city, state, gstin, phone } at the time of the bill. */
    party: jsonb("party").notNull(),
    /** { name, address, city, state, gstin, phone, bankName, bankAccount, bankIfsc, upiId }. */
    seller: jsonb("seller").notNull(),
    interstate: boolean("interstate").notNull(),
    /** Freight/packing, rupees. */
    charges: numeric("charges", { precision: 14, scale: 2 }).notNull().default("0"),
    /** Kept for lists and reports; always recomputed from the lines when saving. */
    total: numeric("total", { precision: 14, scale: 2 }).notNull(),
    /** The dispatch revision this bill was made from (shows when the dispatch changed since). */
    dispatchRev: integer("dispatch_rev").notNull(),
    notes: text("notes"),
    /** Printed in the invoice header, as on Tally bills. All optional. */
    transport: text("transport"),
    destination: text("destination"),
    /** Dispatch doc / LR / bilty number. */
    docket: text("docket"),
    paymentTerms: text("payment_terms"),
    /** { name, address } when the goods go somewhere other than the buyer. */
    shipTo: jsonb("ship_to"),
    status: billStatusEnum("status").notNull(),
    reason: text("reason"),
    createdBy: createdBy(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("bill_revisions_bill_rev_uq").on(t.billId, t.rev),
    index("bill_revisions_company_party_idx").on(t.companyId, t.partyId),
    // Not unique: a bill's revisions share its number. A trigger (0018) keeps a number to one bill per firm.
    index("bill_revisions_company_number_idx").on(t.companyId, t.number),
  ],
);

export const billLines = pgTable(
  "bill_lines",
  {
    id: id(),
    companyId: companyId(),
    billRevisionId: uuid("bill_revision_id")
      .notNull()
      .references(() => billRevisions.id),
    lineNo: integer("line_no").notNull(),
    itemId: uuid("item_id").references(() => items.id),
    /** As printed, e.g. "D-4012 Suit · Red". */
    name: text("name").notNull(),
    hsn: text("hsn"),
    quantity: quantity(),
    unit: text("unit").notNull(),
    /** Rupees per unit. */
    rate: numeric("rate", { precision: 14, scale: 2 }).notNull(),
    discountPct: numeric("discount_pct", { precision: 5, scale: 2 }).notNull().default("0"),
    gstRate: numeric("gst_rate", { precision: 5, scale: 2 }).notNull().default("0"),
  },
  (t) => [index("bill_lines_revision_idx").on(t.billRevisionId), index("bill_lines_company_item_idx").on(t.companyId, t.itemId)],
);

/** The last number used per firm, series and financial year. Numbers are never reused. */
export const billCounters = pgTable(
  "bill_counters",
  {
    companyId: companyId(),
    kind: billKindEnum("kind").notNull(),
    /** "26-27" */
    fy: text("fy").notNull(),
    last: integer("last").notNull(),
  },
  (t) => [uniqueIndex("bill_counters_uq").on(t.companyId, t.kind, t.fy)],
);

// ---------------------------------------------------------------- WhatsApp group agent
//
// One WhatsApp Business number serves many firms; each firm has its own group,
// created through Meta's Groups API. Every webhook body is kept as it came
// (append-only), each message in it is processed once (unique message id), and
// what the AI read becomes a draft that a person approves before anything is
// saved. See src/whatsapp/README.md.

export const whatsappGroupStatusEnum = pgEnum("whatsapp_group_status", ["active", "suspended", "deleted"]);

/** A firm's WhatsApp group. The group id is the only way a message finds its firm. */
export const whatsappGroups = pgTable(
  "whatsapp_groups",
  {
    id: id(),
    companyId: companyId(),
    /** Meta's group id; null until Meta's group_create webhook brings it (live mode). */
    waGroupId: text("wa_group_id"),
    /** Meta's request id from "create group", matched against that webhook. */
    requestId: text("request_id"),
    subject: text("subject"),
    inviteLink: text("invite_link"),
    /** Language of the agent's replies in this group. */
    language: languageEnum("language").notNull().default("hi"),
    status: whatsappGroupStatusEnum("status").notNull().default("active"),
    /** Save an owner's or supervisor's order at once when every name is known and nothing is unclear. Off unless the firm turns it on. */
    autoApprove: boolean("auto_approve").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("whatsapp_groups_wa_group_uq").on(t.waGroupId), index("whatsapp_groups_company_idx").on(t.companyId)],
);

/** Every webhook body exactly as Meta sent it (after its signature was checked). Append-only. */
export const whatsappWebhooks = pgTable("whatsapp_webhooks", {
  id: id(),
  body: jsonb("body").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
});

export const whatsappEventTypeEnum = pgEnum("whatsapp_event_type", [
  "message",
  "status",
  "group_lifecycle",
  "group_participants",
  "group_settings",
  "group_status",
]);
export const whatsappEventStateEnum = pgEnum("whatsapp_event_state", ["pending", "processing", "done", "failed", "unrouted", "needs_manual"]);

/** One message, delivery status or group change from a webhook, processed once. */
export const whatsappEvents = pgTable(
  "whatsapp_events",
  {
    id: id(),
    webhookId: uuid("webhook_id")
      .notNull()
      .references(() => whatsappWebhooks.id),
    /** Message id for messages; otherwise built from the event's own fields. A repeat delivery is dropped. */
    dedupeKey: text("dedupe_key").notNull(),
    type: whatsappEventTypeEnum("type").notNull(),
    waGroupId: text("wa_group_id"),
    /** Set once the group is known; null while unrouted. */
    companyId: uuid("company_id").references(() => companies.id),
    waMessageId: text("wa_message_id"),
    /** Sender's phone (E.164) when Meta gives it, and their business-scoped id. */
    senderPhone: text("sender_phone"),
    senderWaUserId: text("sender_wa_user_id"),
    /** The message / status / group object, with the webhook's metadata. */
    payload: jsonb("payload").notNull(),
    state: whatsappEventStateEnum("state").notNull().default("pending"),
    /** What was done: "draft", "answer", "chatter", "approved", "unknown_sender"… */
    outcome: text("outcome"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    lastError: text("last_error"),
    receivedAt: createdAt(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("whatsapp_events_dedupe_uq").on(t.dedupeKey),
    index("whatsapp_events_state_idx").on(t.state, t.nextAttemptAt),
    index("whatsapp_events_company_idx").on(t.companyId, t.receivedAt),
    index("whatsapp_events_message_idx").on(t.waMessageId),
  ],
);

export const whatsappDraftStateEnum = pgEnum("whatsapp_draft_state", ["pending", "approved", "edited", "rejected", "expired"]);
export const whatsappDraftKindEnum = pgEnum("whatsapp_draft_kind", ["order", "dispatch", "unclear", "stock"]);

/**
 * An entry read from a group message, waiting in the Inbox. One message can
 * hold entries for several parties: one draft each. Nothing reaches orders or
 * dispatches until a person approves (in the app, or by replying in the group).
 */
export const whatsappDrafts = pgTable(
  "whatsapp_drafts",
  {
    id: id(),
    companyId: companyId(),
    groupId: uuid("group_id")
      .notNull()
      .references(() => whatsappGroups.id),
    eventId: uuid("event_id")
      .notNull()
      .references(() => whatsappEvents.id),
    /** The group message it came from; a reply to it approves or rejects. */
    waMessageId: text("wa_message_id").notNull(),
    entryIndex: integer("entry_index").notNull().default(0),
    kind: whatsappDraftKindEnum("kind").notNull(),
    inputMethod: inputMethodEnum("input_method").notNull(),
    senderUserId: uuid("sender_user_id").references(() => users.id),
    senderPhone: text("sender_phone"),
    state: whatsappDraftStateEnum("state").notNull().default("pending"),
    /** needs_review: unclear message; needs_manual: could not be read after retries; unknown_sender. */
    flag: text("flag"),
    /** ExtractionResult with this one entry (or a failure with an empty draft), as the review screen takes it. */
    result: jsonb("result").notNull(),
    /** Per-field confidence 0–1: { overall, kind, party, lines: [{ item, quantity }] }. */
    confidence: jsonb("confidence").notNull(),
    sourceText: text("source_text"),
    imageAttachmentId: uuid("image_attachment_id").references(() => attachments.id),
    audioAttachmentId: uuid("audio_attachment_id").references(() => attachments.id),
    decidedBy: uuid("decided_by").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedVia: text("decided_via"),
    reason: text("reason"),
    /** The order or dispatch it became. */
    entityId: uuid("entity_id"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("whatsapp_drafts_event_entry_uq").on(t.eventId, t.entryIndex),
    index("whatsapp_drafts_company_state_idx").on(t.companyId, t.state, t.createdAt),
    index("whatsapp_drafts_message_idx").on(t.waMessageId),
  ],
);

export const whatsappOutboundStateEnum = pgEnum("whatsapp_outbound_state", ["queued", "sent", "delivered", "read", "failed", "merged"]);

/** What the agent says in a group. At most one per cause (event); queued ones for a group go out as one message. */
export const whatsappOutbound = pgTable(
  "whatsapp_outbound",
  {
    id: id(),
    companyId: companyId(),
    groupId: uuid("group_id")
      .notNull()
      .references(() => whatsappGroups.id),
    /** What it answers: "event:<id>" or "approval:<draft id>". Unique, so one cause never gets two messages. */
    causeKey: text("cause_key").notNull(),
    text: text("text").notNull(),
    /** Quote this message (the question asked, or the approved order). */
    replyTo: text("reply_to"),
    state: whatsappOutboundStateEnum("state").notNull().default("queued"),
    /** Meta's id of the message as sent (shared by queued rows sent together). */
    waMessageId: text("wa_message_id"),
    /** For a clarifying question: the candidates offered, so a reply can pick one. */
    meta: jsonb("meta"),
    error: text("error"),
    attempts: integer("attempts").notNull().default(0),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("whatsapp_outbound_cause_uq").on(t.causeKey),
    index("whatsapp_outbound_group_state_idx").on(t.groupId, t.state),
    index("whatsapp_outbound_message_idx").on(t.waMessageId),
  ],
);
