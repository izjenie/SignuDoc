import {
  getDb,
  queryOne,
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "./db/connection.ts";
import {
  emeteraiModeForEnvelope,
  resolveEmeteraiMode,
} from "./emeterai-settings.ts";
import {
  readEmeteraiConfig,
  type EmeteraiMode,
} from "./services/emeterai/config.ts";
import {
  EMETERAI_DOCUMENT_TYPES,
  findEmeteraiDocumentType,
  type EmeteraiDocumentType,
} from "./services/emeterai/document-types.ts";
import {
  emeteraiBoxOnPage,
  emeteraiPlacementSchema,
} from "./services/emeterai/placement.ts";
import {
  deleteEmeteraiPlacement,
  EMETERAI_ATTEMPT_LEASE_SECONDS,
  getEmeteraiPlacement,
  saveEmeteraiPlacement,
  type EmeteraiPlacementRecord,
} from "./services/emeterai/store.ts";
import { readStoredSettings } from "./settings.ts";
import type { EnvSource } from "./utils/env.ts";

// What the sender does with a draft's e-Meterai: see it, place it, move it,
// take it off. The envelope must be theirs and still a draft, checked under
// the same row lock the field editor's saves take, so a placement cannot
// change while the envelope is being sent.

export class EmeteraiPlacementError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "EmeteraiPlacementError";
    this.statusCode = statusCode;
  }
}

/** The placement as the editor holds it. */
export type EmeteraiPlacementView = {
  documentType: string;
  documentTypeName: string;
  height: number;
  page: number;
  width: number;
  x: number;
  y: number;
};

/** What the prepare page needs to offer the e-Meterai. */
export type EmeteraiEditorState = {
  documentTypes: readonly EmeteraiDocumentType[];
  mode: EmeteraiMode;
  placement: EmeteraiPlacementView | null;
};

function toView(record: EmeteraiPlacementRecord): EmeteraiPlacementView {
  return {
    documentType: record.documentType,
    documentTypeName: record.documentTypeName,
    height: record.height,
    page: record.page,
    width: record.width,
    x: record.x,
    y: record.y,
  };
}

/**
 * The e-Meterai state for the sender's own envelope, or null when e-Meterai
 * is not set up on this site or the envelope is not theirs.
 */
export async function getEmeteraiEditorStateForUser(
  userId: string,
  envelopeId: string,
  {
    database = getDb(),
    env = process.env,
  }: { database?: DbExecutor; env?: EnvSource } = {},
): Promise<EmeteraiEditorState | null> {
  if (!readEmeteraiConfig(env)) {
    return null;
  }

  const owned = await queryOne(
    database,
    `SELECT id FROM envelopes WHERE id = $1 AND user_id = $2`,
    [envelopeId, userId],
  );

  if (!owned) {
    return null;
  }

  const record = await getEmeteraiPlacement(envelopeId, database);
  const settings = await readStoredSettings(database);

  return {
    documentTypes: EMETERAI_DOCUMENT_TYPES,
    // As the envelope would go out now: see emeteraiModeForEnvelope.
    mode: emeteraiModeForEnvelope(resolveEmeteraiMode(settings, env), {
      part11: settings?.part11Mode ?? false,
    }),
    placement: record ? toView(record) : null,
  };
}

const placementInputSchema = emeteraiPlacementSchema.pick({
  documentType: true,
  documentTypeName: true,
  page: true,
  x: true,
  y: true,
});

/**
 * Places the e-Meterai on a draft, or moves it. The box's size is not the
 * sender's to choose: it is the meterai's fixed size on the chosen page.
 */
export async function setDraftEmeteraiPlacement(
  userId: string,
  envelopeId: string,
  input: unknown,
  {
    database = getDb(),
    env = process.env,
  }: { database?: DbPool; env?: EnvSource } = {},
): Promise<EmeteraiPlacementView> {
  if (!readEmeteraiConfig(env)) {
    throw new EmeteraiPlacementError(
      "e-Meterai is not set up on this site.",
      409,
    );
  }

  const parsed = placementInputSchema.parse(input);

  if (!findEmeteraiDocumentType(parsed.documentType, parsed.documentTypeName)) {
    throw new EmeteraiPlacementError(
      "Choose a document type from the list.",
      400,
    );
  }

  return withTransaction(async (tx) => {
    const envelope = await queryOne<{ status: string }>(
      tx,
      `SELECT status FROM envelopes
        WHERE id = $1 AND user_id = $2
        FOR NO KEY UPDATE`,
      [envelopeId, userId],
    );

    if (!envelope) {
      throw new EmeteraiPlacementError("Envelope not found.", 404);
    }

    if (envelope.status !== "draft") {
      throw new EmeteraiPlacementError(
        "Only draft envelopes can be updated.",
        409,
      );
    }

    const page = await queryOne<{ heightPt: number; widthPt: number }>(
      tx,
      `SELECT width_pt AS "widthPt", height_pt AS "heightPt"
         FROM envelope_pages
        WHERE envelope_id = $1 AND page_number = $2`,
      [envelopeId, parsed.page],
    );

    if (!page) {
      throw new EmeteraiPlacementError(
        "The e-Meterai must be placed on an existing page in this document.",
        400,
      );
    }

    const box = emeteraiBoxOnPage(page, { x: parsed.x, y: parsed.y });

    await saveEmeteraiPlacement(
      envelopeId,
      {
        documentType: parsed.documentType,
        documentTypeName: parsed.documentTypeName,
        page: parsed.page,
        ...box,
      },
      tx,
    );

    const saved = await getEmeteraiPlacement(envelopeId, tx);

    if (!saved) {
      throw new EmeteraiPlacementError(
        "The e-Meterai could not be saved.",
        500,
      );
    }

    return toView(saved);
  }, database);
}

/** Takes the e-Meterai off a draft. Nothing happens when it has none. */
export async function clearDraftEmeteraiPlacement(
  userId: string,
  envelopeId: string,
  { database = getDb() }: { database?: DbPool } = {},
): Promise<void> {
  await withTransaction(async (tx) => {
    const envelope = await queryOne<{ status: string }>(
      tx,
      `SELECT status FROM envelopes
        WHERE id = $1 AND user_id = $2
        FOR NO KEY UPDATE`,
      [envelopeId, userId],
    );

    if (!envelope) {
      throw new EmeteraiPlacementError("Envelope not found.", 404);
    }

    if (envelope.status !== "draft") {
      throw new EmeteraiPlacementError(
        "Only draft envelopes can be updated.",
        409,
      );
    }

    await deleteEmeteraiPlacement(envelopeId, tx);
  }, database);
}

/** How an envelope's e-Meterai stands, for the envelope's page. */
export type EmeteraiEnvelopeStatus = {
  documentTypeName: string;
  /** Why the last try failed, when the state is "failed". */
  error: string | null;
  mode: EmeteraiMode;
  page: number;
  /**
   * A serial number is already taken from the quota for this document,
   * though it is not affixed yet. Trying again uses the same one.
   */
  serialReserved: boolean;
  /** Peruri's serial number, once the document carries it. */
  serialNumber: string | null;
  stampedAt: number | null;
  /**
   * - waiting: goes on once everyone has signed;
   * - affixing: a try is under way;
   * - failed: the last try failed, and the sender can try again;
   * - affixed: on the document;
   * - skipped: the sender finished the envelope without it.
   */
  state: "affixed" | "affixing" | "failed" | "skipped" | "waiting";
};

/**
 * How the e-Meterai of an envelope that was sent stands, or null when the
 * envelope went out without one (or ended before it was affixed).
 */
export async function getEmeteraiStatusForEnvelope(
  envelope: { id: string; status: string },
  {
    database = getDb(),
    now = Math.floor(Date.now() / 1000),
  }: { database?: DbExecutor; now?: number } = {},
): Promise<EmeteraiEnvelopeStatus | null> {
  if (envelope.status === "draft") {
    return null;
  }

  const placement = await getEmeteraiPlacement(envelope.id, database);

  if (!placement || !placement.mode) {
    return null;
  }

  const base = {
    documentTypeName: placement.documentTypeName,
    error: null,
    mode: placement.mode,
    page: placement.page,
    serialNumber: null,
    serialReserved: false,
    stampedAt: null,
  };

  if (placement.stampedAt !== null) {
    return {
      ...base,
      serialNumber: placement.serialNumber,
      stampedAt: placement.stampedAt,
      state: "affixed",
    };
  }

  if (placement.skippedAt !== null) {
    return { ...base, state: "skipped" };
  }

  if (placement.mode === "before") {
    // Affixed when the envelope is sent, or the envelope is not sent.
    return null;
  }

  if (envelope.status === "sent") {
    return { ...base, state: "waiting" };
  }

  if (envelope.status !== "completed") {
    // Declined, voided or expired: there is no signed document to put it on.
    return null;
  }

  if (
    placement.attemptStartedAt !== null &&
    placement.attemptStartedAt > now - EMETERAI_ATTEMPT_LEASE_SECONDS
  ) {
    return { ...base, state: "affixing" };
  }

  return {
    ...base,
    error:
      placement.lastError ??
      "The last try to affix the e-Meterai did not finish.",
    serialReserved: placement.serialNumber !== null,
    state: "failed",
  };
}
