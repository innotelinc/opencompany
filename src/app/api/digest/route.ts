import { fail, ok, readJson, unexpected } from "@/lib/api";
import { buildDailyDigest } from "@/lib/domain/digest";
import { recordActivity } from "@/lib/domain/repo";
import { sendMail } from "@/lib/mail";
import { getSession } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const session = await getSession();
    return ok({ digest: buildDailyDigest(session.company.id) });
  } catch (error) {
    return unexpected(error);
  }
}

export async function POST(request: Request) {
  try {
    const session = await getSession();
    const body = await readJson<{ action?: string }>(request);
    if (body.action !== "send") return fail("Use {\"action\":\"send\"} to email the digest.");

    const digest = buildDailyDigest(session.company.id);
    const result = await sendMail({
      to: session.owner.email,
      subject: digest.title,
      text: digest.bodyMd,
    });
    if (!result.ok) return fail(result.reason, 400);

    recordActivity({
      companyId: session.company.id,
      actorType: "human",
      actorId: session.owner.id,
      type: "digest.emailed",
      summary: `Owner emailed the daily digest to ${session.owner.email}.`,
      payload: { date: digest.date },
    });
    return ok({ sent: true, to: session.owner.email, digest });
  } catch (error) {
    return unexpected(error);
  }
}
