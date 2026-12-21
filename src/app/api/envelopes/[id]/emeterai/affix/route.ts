import { NextResponse } from "next/server";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { getDb } from "@/lib/db/connection";
import { logRouteError } from "@/lib/security/logging";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { retryEmeteraiForEnvelope, SigningMutationError } from "@/lib/signing";

type EnvelopeEmeteraiAffixRouteContext = {
  params: Promise<{
    id: string;
  }>;
};

const noStore = { "cache-control": "private, no-store" };

// The sender tries again to have the e-Meterai affixed to an envelope
// everyone has signed.
export async function POST(
  request: Request,
  context: EnvelopeEmeteraiAffixRouteContext,
) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const { id } = await context.params;
  const rateLimitResponse = await applyRateLimit({
    category: "envelope_emeterai_affix",
    key: buildRateLimitKey(["envelope-emeterai-affix", session.user.id, id]),
    limit: 10,
    request,
    userId: session.user.id,
    windowMs: 10 * 60 * 1000,
  });

  if (rateLimitResponse) {
    rateLimitResponse.headers.set("cache-control", "private, no-store");
    return rateLimitResponse;
  }

  try {
    const outcome = await retryEmeteraiForEnvelope(session.user.id, id, {
      database: getDb(),
    });

    switch (outcome.status) {
      case "affixed":
        return NextResponse.json(
          { serialNumber: outcome.serialNumber, status: "affixed" },
          { headers: noStore, status: 200 },
        );
      case "busy":
        return NextResponse.json(
          {
            error:
              "The e-Meterai is being affixed right now. Check again in a moment.",
          },
          { headers: noStore, status: 409 },
        );
      case "not-needed":
        return NextResponse.json(
          { error: "There is no e-Meterai waiting on this envelope." },
          { headers: noStore, status: 409 },
        );
      case "failed":
        return NextResponse.json(
          { code: outcome.code, error: outcome.message },
          { headers: noStore, status: 502 },
        );
    }
  } catch (error) {
    if (error instanceof SigningMutationError) {
      return NextResponse.json(
        { error: error.message },
        { headers: noStore, status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "envelope_emeterai_affix_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while affixing an envelope's e-Meterai.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to affix the e-Meterai." },
      { headers: noStore, status: 500 },
    );
  }
}
