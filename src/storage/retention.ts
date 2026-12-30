import { and, eq, lt, notExists, or } from "drizzle-orm";
import { attachments, captures, dispatchRevisions, orderRevisions, stockMovements, whatsappDrafts } from "@/db/schema";
import type { Db } from "@/db/types";
import type { StorageProvider } from ".";

// Only abandoned uploads. Even failed captures may be retried from the inbox.
export async function cleanMedia(db: Db, files: Pick<StorageProvider, "del">, {
  days = 90, enabled = false, now = new Date(),
}: { days?: number; enabled?: boolean; now?: Date } = {}) {
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  if (!Number.isSafeInteger(days) || days < 1 || !Number.isFinite(cutoff.getTime())) throw new Error("Invalid MEDIA_RETENTION_DAYS");

  const id = attachments.id;
  const eligible = and(
    lt(attachments.createdAt, cutoff),
    notExists(db.select().from(orderRevisions).where(eq(orderRevisions.sourceAttachmentId, id))),
    notExists(db.select().from(dispatchRevisions).where(or(eq(dispatchRevisions.sourceAttachmentId, id), eq(dispatchRevisions.parcelPhotoId, id)))),
    notExists(db.select().from(stockMovements).where(eq(stockMovements.sourceAttachmentId, id))),
    notExists(db.select().from(captures).where(or(eq(captures.imageAttachmentId, id), eq(captures.audioAttachmentId, id)))),
    notExists(db.select().from(whatsappDrafts).where(or(eq(whatsappDrafts.imageAttachmentId, id), eq(whatsappDrafts.audioAttachmentId, id)))),
  );
  const batch = await db.select({ id }).from(attachments).where(eligible).orderBy(attachments.createdAt, id).limit(50);
  const result = { dryRun: !enabled, candidates: batch.length, deleted: 0, failed: 0 };
  if (!enabled) return result;

  for (const row of batch) {
    try {
      // Recheck references and claim the row before touching storage. A failed
      // delete rolls back the metadata so the next run can retry.
      const deleted = await db.transaction(async (tx) => {
        const [claimed] = await tx.delete(attachments).where(and(eq(id, row.id), eligible)).returning({ key: attachments.storageKey });
        if (!claimed) return false;
        await files.del(claimed.key);
        return true;
      });
      if (deleted) result.deleted++;
    } catch {
      result.failed++;
    }
  }
  return result;
}
