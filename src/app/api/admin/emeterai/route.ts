import { NextResponse } from "next/server";

import { requireAdminSession } from "@/lib/auth/admin";
import {
  EmeteraiSettingsError,
  setEmeteraiMode,
  toEmeteraiSettingsView,
} from "@/lib/emeterai-settings";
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
import { readStoredSettings } from "@/lib/settings";

const noStore = { "cache-control": "private, no-store" };

// Chooses when the e-Meterai is affixed. Administrators only.
export async function PUT(request: Request) {
  const sessionResult = await requireAdminSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const rateLimitResponse = await applyRateLimit({
    category: "emeterai_mode_change",
    key: buildRateLimitKey(["emeterai-mode", session.user.id]),
    limit: 30,
    request,
    userId: session.user.id,
    windowMs: 10 * 60 * 1000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const body = (await request.json().catch(() => null)) as {
    mode?: unknown;
  } | null;

  try {
    await setEmeteraiMode(
      {
        email: session.user.email,
        ipAddress: getClientIpAddress(request.headers),
        userAgent: getRequestUserAgent(request.headers),
        userId: session.user.id,
      },
      body?.mode,
    );

    // Read back rather than trusting the cache, so the panel shows exactly
    // what is stored.
    return NextResponse.json(
      { emeterai: toEmeteraiSettingsView(await readStoredSettings()) },
      { headers: noStore },
    );
  } catch (error) {
    if (error instanceof EmeteraiSettingsError) {
      return NextResponse.json(
        { error: error.message },
        { headers: noStore, status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "emeterai_mode_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while changing the e-Meterai mode.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "That change could not be saved." },
      { headers: noStore, status: 500 },
    );
  }
}
