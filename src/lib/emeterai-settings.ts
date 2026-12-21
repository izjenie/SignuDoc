import { getDb, withTransaction, type DbPool } from "./db/connection.ts";
import {
  createEmeteraiClient,
  type FetchLike,
} from "./services/emeterai/client.ts";
import {
  isEmeteraiMode,
  readDefaultEmeteraiMode,
  readEmeteraiConfig,
  type EmeteraiEnvironment,
  type EmeteraiMode,
} from "./services/emeterai/config.ts";
import { recordSystemAuditEvent } from "./services/system-audit.ts";
import {
  readStoredSettings,
  saveSettings,
  type AppSettings,
} from "./settings.ts";
import type { EnvSource } from "./utils/env.ts";

// The install's e-Meterai settings: which Peruri account it uses (from the
// environment, never stored), and when the e-Meterai is affixed (chosen by
// an administrator in Settings).

/**
 * The mode in effect: the administrator's choice, or the install's default
 * (EMETERAI_MODE, else "after") when nobody has chosen.
 */
export function resolveEmeteraiMode(
  settings: Pick<AppSettings, "emeteraiMode"> | null,
  env: EnvSource = process.env,
): EmeteraiMode {
  return settings?.emeteraiMode ?? readDefaultEmeteraiMode(env);
}

/** What the e-Meterai panel in Settings shows. */
/**
 * The mode one envelope goes out under. A Part 11 envelope's signed PDF is
 * drawn again whole, with what Part 11 has printed beside each signature,
 * and an e-Meterai affixed first would not come through that with Peruri's
 * signature intact. So a Part 11 envelope's e-Meterai goes on after
 * signing, whatever the install's choice.
 */
export function emeteraiModeForEnvelope(
  mode: EmeteraiMode,
  envelope: { part11: boolean },
): EmeteraiMode {
  return mode === "before" && envelope.part11 ? "after" : mode;
}

export type EmeteraiSettingsView = {
  /** The Peruri account in use, or null when e-Meterai is not set up. */
  account: { environment: EmeteraiEnvironment; user: string } | null;
  mode: EmeteraiMode;
};

export function toEmeteraiSettingsView(
  settings: Pick<AppSettings, "emeteraiMode"> | null,
  env: EnvSource = process.env,
): EmeteraiSettingsView {
  const config = readEmeteraiConfig(env);

  return {
    account: config
      ? { environment: config.environment, user: config.user }
      : null,
    mode: resolveEmeteraiMode(settings, env),
  };
}

export class EmeteraiSettingsError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "EmeteraiSettingsError";
    this.statusCode = statusCode;
  }
}

type Actor = {
  email: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  userId: string;
};

/**
 * Saves when the e-Meterai is affixed, with a line in the install's audit
 * trail. An envelope already sent keeps the mode it was sent under.
 */
export async function setEmeteraiMode(
  actor: Actor,
  mode: unknown,
  {
    database = getDb(),
    env = process.env,
  }: { database?: DbPool; env?: EnvSource } = {},
): Promise<EmeteraiMode> {
  if (!isEmeteraiMode(mode)) {
    throw new EmeteraiSettingsError(
      "Choose when the e-Meterai is affixed.",
      400,
    );
  }

  await withTransaction(async (tx) => {
    // Settings are one row; holding it keeps two changes from crossing.
    await tx.query(`SELECT id FROM app_settings WHERE id FOR UPDATE`);

    const current = await readStoredSettings(tx);
    const from = resolveEmeteraiMode(current, env);

    if (current?.emeteraiMode === mode) {
      return;
    }

    await saveSettings({ emeteraiMode: mode }, tx);

    if (from !== mode) {
      await recordSystemAuditEvent(
        {
          actorEmail: actor.email,
          actorUserId: actor.userId,
          event: "settings_changed",
          ipAddress: actor.ipAddress ?? null,
          metadata: { changes: { emeteraiMode: { from, to: mode } } },
          userAgent: actor.userAgent ?? null,
        },
        tx,
      );
    }
  }, database);

  return mode;
}

/** How many e-Meterai the account can still affix. */
export type EmeteraiBalance = {
  /** Serial numbers already made but not affixed yet. */
  notStamped: number;
  /** Quota bought and not used. */
  remaining: number;
};

/**
 * Asks Peruri for the account's quota. Throws EmeteraiSettingsError when
 * e-Meterai is not set up, and the client's own errors when Peruri refuses
 * the account or cannot be reached.
 */
export async function readEmeteraiBalance({
  env = process.env,
  fetch,
}: { env?: EnvSource; fetch?: FetchLike } = {}): Promise<EmeteraiBalance> {
  const config = readEmeteraiConfig(env);

  if (!config) {
    throw new EmeteraiSettingsError(
      "e-Meterai is not set up on this site.",
      409,
    );
  }

  const client = createEmeteraiClient(config, fetch ? { fetch } : {});
  const { token } = await client.login();
  const balance = await client.checkSaldo(token);

  return { notStamped: balance.notStamp, remaining: balance.saldo };
}
