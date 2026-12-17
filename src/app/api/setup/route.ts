import { fail, ok, readJson, unexpected } from "@/lib/api";
import { getCompanyProfile, saveCompanyProfile } from "@/lib/domain/setup";
import { getSession } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const session = await getSession();
    return ok({ profile: getCompanyProfile(session.company.id) });
  } catch (error) {
    return unexpected(error);
  }
}

export async function POST(request: Request) {
  try {
    const session = await getSession();
    const body = await readJson<{
      companyName?: string;
      address?: string;
      phone?: string;
      website?: string;
      mission?: string;
      businessIdea?: string;
      assistantName?: string;
    }>(request);
    const result = saveCompanyProfile({
      companyId: session.company.id,
      ownerId: session.owner.id,
      companyName: body.companyName,
      address: body.address,
      phone: body.phone,
      website: body.website,
      mission: body.mission,
      businessIdea: body.businessIdea,
      assistantName: body.assistantName,
    });
    if (!result.ok) return fail(result.reason ?? "Could not save the setup.");
    return ok({ profile: result.profile });
  } catch (error) {
    return unexpected(error);
  }
}
