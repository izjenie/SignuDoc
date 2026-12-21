import { NextResponse } from "next/server";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { getDb } from "@/lib/db/connection";
import { logRouteError } from "@/lib/security/logging";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import {
  getClientIpAddress,
  getRequestPathname,
  getRequestUserAgent,
} from "@/lib/security/request";
import {
  finishEnvelopeWithoutEmeterai,
  SigningMutationError,
} from "@/lib/signing";

type EnvelopeEmeteraiSkipRouteContext = {
  params: Promise<{
    id: string;
  }>;
};

const noStore = { "cache-control": "private, no-store" };

// The sender finishes an envelope without the e-Meterai that could not be
// affixed: the signed document stays as it is, and the completion emails
// that were held back go out.
export async function POST(
  request: Request,
  context: EnvelopeEmeteraiSkipRouteContext,
) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const { id } = await context.params;
  const ipAddress = getClientIpAddress(request.headers);
  const rateLimitResponse = await applyRateLimit({
    category: "envelope_emeterai_skip",
    key: buildRateLimitKey(["envelope-emeterai-skip", session.user.id, id]),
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
    await finishEnvelopeWithoutEmeterai(session.user.id, id, {
      database: getDb(),
      requestMeta: {
        ipAddress,
        userAgent: getRequestUserAgent(request.headers),
      },
    });

    return NextResponse.json(
      { status: "skipped" },
      { headers: noStore, status: 200 },
    );
  } catch (error) {
    if (error instanceof SigningMutationError) {
      return NextResponse.json(
        { error: error.message },
        { headers: noStore, status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "envelope_emeterai_skip_failure",
      ipAddress,
      message: "Unexpected failure while finishing without an e-Meterai.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to finish this envelope without the e-Meterai." },
      { headers: noStore, status: 500 },
    );
  }
}
