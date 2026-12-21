import fs from "node:fs";
import { Readable } from "node:stream";
import { fail, unexpected } from "@/lib/api";
import { getSession } from "@/lib/session";
import { listBackups } from "@/lib/db/backup";
import { recordActivity } from "@/lib/domain/repo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Download one local backup file by name. The name is looked up in the backup
 * folder listing and never used as a path itself, so a crafted name cannot
 * escape the folder. Owner session required; the download is written to the
 * audit trail.
 */
export async function GET(_request: Request, context: { params: Promise<{ name: string }> }) {
  try {
    const session = await getSession();
    const { name } = await context.params;
    const backup = listBackups().find((candidate) => candidate.name === name);
    if (!backup) return fail("Backup file not found.", 404);
    try {
      recordActivity({
        companyId: session.company.id,
        actorType: "human",
        actorId: session.owner.id,
        type: "backup.downloaded",
        summary: `Backup downloaded: ${backup.name} (${backup.bytes} bytes).`,
        payload: { name: backup.name, bytes: backup.bytes },
      });
    } catch (error) {
      console.error("[opencompany:backups] audit write failed:", error);
    }
    const body = Readable.toWeb(fs.createReadStream(backup.path)) as unknown as BodyInit;
    return new Response(body, {
      headers: {
        "content-type": "application/vnd.sqlite3",
        "content-length": String(backup.bytes),
        "content-disposition": `attachment; filename="${backup.name}"`,
        "cache-control": "no-store",
      },
    });
  } catch (error) {
    return unexpected(error);
  }
}
