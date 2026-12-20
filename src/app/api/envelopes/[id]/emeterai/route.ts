import { NextResponse } from "next/server";
import { ZodError } from "zod";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { getDb } from "@/lib/db/connection";
import {
  clearDraftEmeteraiPlacement,
  EmeteraiPlacementError,
  setDraftEmeteraiPlacement,
} from "@/lib/emeterai-placement";
import { logRouteError } from "@/lib/security/logging";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";

type EnvelopeEmeteraiRouteContext = {
  params: Promise<{
    id: string;
  }>;
};

const noStore = { "cache-control": "private, no-store" };

function failure(
  error: unknown,
  request: Request,
  userId: string,
  fallback: string,
) {
  if (error instanceof ZodError) {
    return NextResponse.json(
      { error: "The e-Meterai's place on the page is not valid." },
      { headers: noStore, status: 400 },
    );
  }

  if (error instanceof EmeteraiPlacementError) {
    return NextResponse.json(
      { error: error.message },
      { headers: noStore, status: error.statusCode },
    );
  }

  logRouteError(error, {
    category: "draft_envelope_emeterai_failure",
    ipAddress: getClientIpAddress(request.headers),
    message: "Unexpected failure while updating a draft's e-Meterai.",
    path: getRequestPathname(request),
    userId,
  });

  return NextResponse.json(
    { error: fallback },
    { headers: noStore, status: 500 },
  );
}

// Places the e-Meterai on a draft, or moves it.
export async function PUT(
  request: Request,
  context: EnvelopeEmeteraiRouteContext,
) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const { id } = await context.params;
  const body = (await request.json().catch(() => null)) as unknown;

  try {
    const placement = await setDraftEmeteraiPlacement(
      session.user.id,
      id,
      body,
      { database: getDb() },
    );

    return NextResponse.json({ placement }, { headers: noStore, status: 200 });
  } catch (error) {
    return failure(
      error,
      request,
      session.user.id,
      "Unable to save the e-Meterai on this draft.",
    );
  }
}

// Takes the e-Meterai off a draft.
export async function DELETE(
  request: Request,
  context: EnvelopeEmeteraiRouteContext,
) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const { id } = await context.params;

  try {
    await clearDraftEmeteraiPlacement(session.user.id, id, {
      database: getDb(),
    });

    return NextResponse.json(
      { placement: null },
      { headers: noStore, status: 200 },
    );
  } catch (error) {
    return failure(
      error,
      request,
      session.user.id,
      "Unable to remove the e-Meterai from this draft.",
    );
  }
}
