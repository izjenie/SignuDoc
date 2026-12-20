import { NextResponse } from "next/server";

import { requireAdminSession } from "@/lib/auth/admin";
import {
  EmeteraiSettingsError,
  readEmeteraiBalance,
} from "@/lib/emeterai-settings";
import { logRouteError } from "@/lib/security/logging";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import {
  EmeteraiError,
  EmeteraiTransportError,
} from "@/lib/services/emeterai/errors";

const noStore = { "cache-control": "private, no-store" };

// Asks Peruri how many e-Meterai the account has left. Administrators only.
// A POST, not a GET: each call signs in to Peruri, so nothing should fetch
// it on its own.
export async function POST(request: Request) {
  const sessionResult = await requireAdminSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const rateLimitResponse = await applyRateLimit({
    category: "emeterai_balance_check",
    key: buildRateLimitKey(["emeterai-balance", session.user.id]),
    limit: 20,
    request,
    userId: session.user.id,
    windowMs: 10 * 60 * 1000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  try {
    return NextResponse.json(
      { balance: await readEmeteraiBalance() },
      { headers: noStore },
    );
  } catch (error) {
    if (error instanceof EmeteraiSettingsError) {
      return NextResponse.json(
        { error: error.message },
        { headers: noStore, status: error.statusCode },
      );
    }

    // Peruri refused the account, or could not be reached. The administrator
    // is told which, in the client's own words; nothing here is secret.
    if (
      error instanceof EmeteraiError ||
      error instanceof EmeteraiTransportError
    ) {
      return NextResponse.json(
        { error: error.message },
        { headers: noStore, status: 502 },
      );
    }

    logRouteError(error, {
      category: "emeterai_balance_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while reading the e-Meterai quota.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "The quota could not be read." },
      { headers: noStore, status: 500 },
    );
  }
}
