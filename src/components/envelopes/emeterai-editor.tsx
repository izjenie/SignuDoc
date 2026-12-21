"use client";

import { StampIcon } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import type { EmeteraiPlacementView } from "@/lib/emeterai-placement";
import type { EmeteraiMode } from "@/lib/services/emeterai/config";
import type { EmeteraiDocumentType } from "@/lib/services/emeterai/document-types";
import { emeteraiBoxOnPage } from "@/lib/services/emeterai/placement";
import { moveFieldRect } from "@/lib/utils/pdf-coords";

// The e-Meterai in the prepare editor. It is the document's, not a signer's:
// one per envelope, of a fixed size, saved on its own (not with the fields).

/**
 * What the editor's selection holds while the e-Meterai is selected. Field
 * ids are UUIDs, so it is never a field's id.
 */
export const EMETERAI_SELECTION_ID = "emeterai";

/** How the e-Meterai's box is drawn on the page. */
export const emeteraiBoxStyle = {
  color: "var(--warning)",
  name: "Document",
  tint: "rgba(138, 83, 0, 0.14)",
} as const;

export type EmeteraiSaveState = "error" | "saved" | "saving";

const autosaveDelayMs = 450;
const saveFailedMessage = "The e-Meterai could not be saved. Try again.";

function roundNormalized(value: number) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

// What is saved: the type, the page and the corner. The size is not, the
// server works it out from the page.
function signatureOf(placement: EmeteraiPlacementView | null) {
  return placement
    ? [
        placement.documentType,
        placement.documentTypeName,
        placement.page,
        roundNormalized(placement.x),
        roundNormalized(placement.y),
      ].join("|")
    : "none";
}

type PageSize = { heightPt: number; pageNumber: number; widthPt: number };

/**
 * The draft's e-Meterai and its saving. A change is saved shortly after it is
 * made, one save at a time, each sending the placement as it is then, so the
 * last change always wins.
 */
export function useEmeteraiPlacement({
  envelopeId,
  initial,
}: {
  envelopeId: string;
  initial: EmeteraiPlacementView | null;
}) {
  const [placement, setPlacement] = useState(initial);
  const [saveState, setSaveState] = useState<EmeteraiSaveState>("saved");
  const [saveError, setSaveError] = useState<string | null>(null);
  const currentRef = useRef(initial);
  const savedSignatureRef = useRef(signatureOf(initial));
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const timerRef = useRef<number | null>(null);
  const interactingRef = useRef(false);

  const send = useCallback(
    async (keepalive: boolean): Promise<boolean> => {
      const next = currentRef.current;
      const signature = signatureOf(next);

      setSaveError(null);

      if (signature === savedSignatureRef.current) {
        setSaveState("saved");
        return true;
      }

      setSaveState("saving");

      let error: string | null = null;

      try {
        const response = await fetch(
          `/api/envelopes/${envelopeId}/emeterai`,
          next
            ? {
                body: JSON.stringify({
                  documentType: next.documentType,
                  documentTypeName: next.documentTypeName,
                  page: next.page,
                  x: next.x,
                  y: next.y,
                }),
                headers: { "content-type": "application/json" },
                keepalive,
                method: "PUT",
              }
            : { keepalive, method: "DELETE" },
        );

        if (!response.ok) {
          const payload = (await response.json().catch(() => null)) as {
            error?: unknown;
          } | null;

          error =
            typeof payload?.error === "string"
              ? payload.error
              : saveFailedMessage;
        }
      } catch {
        error = saveFailedMessage;
      }

      if (error) {
        setSaveError(error);
        setSaveState("error");
        return false;
      }

      savedSignatureRef.current = signature;

      // Changed again while this save was on its way: the save that change
      // asked for follows, and says "Saved" when it is done.
      if (signatureOf(currentRef.current) === signature) {
        setSaveState("saved");
      }

      return true;
    },
    [envelopeId],
  );

  const persist = useCallback(
    (keepalive = false): Promise<boolean> => {
      const run = saveChainRef.current.then(() => send(keepalive));

      saveChainRef.current = run.then(
        () => undefined,
        () => undefined,
      );

      return run;
    },
    [send],
  );

  const cancelTimer = useCallback(() => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const scheduleSave = useCallback(() => {
    cancelTimer();
    setSaveState("saving");

    // Not while it is being dragged: the save follows when it is let go.
    if (interactingRef.current) {
      return;
    }

    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void persist();
    }, autosaveDelayMs);
  }, [cancelTimer, persist]);

  const update = useCallback(
    (next: EmeteraiPlacementView | null) => {
      currentRef.current = next;
      setPlacement(next);
      scheduleSave();
    },
    [scheduleSave],
  );

  /** Puts the e-Meterai on this page, its box centred on the point given. */
  const place = useCallback(
    (
      page: PageSize,
      centre: { x: number; y: number },
      fallbackType: EmeteraiDocumentType,
    ) => {
      const size = emeteraiBoxOnPage(page);
      const box = emeteraiBoxOnPage(page, {
        x: centre.x - size.width / 2,
        y: centre.y - size.height / 2,
      });
      const current = currentRef.current;

      update({
        ...box,
        documentType: current?.documentType ?? fallbackType.kode,
        documentTypeName: current?.documentTypeName ?? fallbackType.nama,
        page: page.pageNumber,
      });
    },
    [update],
  );

  const moveBy = useCallback(
    (deltaX: number, deltaY: number) => {
      const current = currentRef.current;

      if (!current || (deltaX === 0 && deltaY === 0)) {
        return;
      }

      const rect = moveFieldRect({ deltaX, deltaY, rect: current });

      update({ ...current, x: rect.x, y: rect.y });
    },
    [update],
  );

  const setDocumentType = useCallback(
    (type: EmeteraiDocumentType) => {
      const current = currentRef.current;

      if (!current) {
        return;
      }

      update({
        ...current,
        documentType: type.kode,
        documentTypeName: type.nama,
      });
    },
    [update],
  );

  const remove = useCallback(() => {
    update(null);
  }, [update]);

  const setInteracting = useCallback(
    (isActive: boolean) => {
      interactingRef.current = isActive;

      if (isActive) {
        cancelTimer();
      } else if (
        signatureOf(currentRef.current) !== savedSignatureRef.current
      ) {
        scheduleSave();
      }
    },
    [cancelTimer, scheduleSave],
  );

  /** Saves a change not sent yet, now. False when the save failed. */
  const flush = useCallback((): Promise<boolean> => {
    cancelTimer();
    return persist();
  }, [cancelTimer, persist]);

  useEffect(() => {
    // Leaving the page before the autosave ran would drop the last change.
    // Send it on the way out; keepalive lets the request finish after the
    // page has gone.
    function flushOnExit() {
      cancelTimer();

      if (signatureOf(currentRef.current) === savedSignatureRef.current) {
        return;
      }

      void persist(true);
    }

    window.addEventListener("pagehide", flushOnExit);

    return () => {
      window.removeEventListener("pagehide", flushOnExit);
      flushOnExit();
    };
  }, [cancelTimer, persist]);

  return {
    flush,
    moveBy,
    place,
    placement,
    remove,
    retry: flush,
    saveError,
    saveState,
    setDocumentType,
    setInteracting,
  };
}

export function EmeteraiToolButton({
  isActive,
  onSelect,
  placedOnPage,
}: {
  isActive: boolean;
  onSelect: () => void;
  /** The page the e-Meterai is on, or null when it is not placed. */
  placedOnPage: number | null;
}) {
  return (
    <button
      aria-label={
        placedOnPage == null
          ? "e-Meterai"
          : `e-Meterai, on page ${String(placedOnPage)}`
      }
      aria-pressed={isActive}
      className={`flex min-h-12 w-full items-center gap-3 rounded-[0.875rem] px-2.5 text-left text-sm font-bold transition ${
        isActive
          ? "bg-(--accent) text-white shadow-(--shadow-sm)"
          : "bg-(--surface) text-(--fg) hover:bg-(--accent-softer) hover:text-(--accent-ink)"
      }`}
      onClick={onSelect}
      type="button"
    >
      <span
        aria-hidden="true"
        className={`inline-flex size-8 shrink-0 items-center justify-center rounded-[0.625rem] ${
          isActive ? "bg-white/20 text-white" : "bg-white text-(--warning)"
        }`}
      >
        <StampIcon className="size-4" strokeWidth={2.2} />
      </span>
      <span className="flex-1">e-Meterai</span>
      <span
        className={`pr-1.5 text-xs font-semibold ${
          isActive ? "text-white/85" : "text-(--tertiary)"
        }`}
      >
        {isActive
          ? "Placing"
          : placedOnPage == null
            ? "Place"
            : `Page ${String(placedOnPage)}`}
      </span>
    </button>
  );
}

/** When the e-Meterai is affixed, in the sender's words, for each mode. */
export function describeEmeteraiMode(mode: EmeteraiMode) {
  if (mode === "before") {
    return "The e-Meterai is affixed when you send the envelope, before anyone signs.";
  }

  if (mode === "placeholder") {
    return "Signers see a marked placeholder here. The real e-Meterai is affixed once everyone has signed.";
  }

  return "The e-Meterai is affixed once everyone has signed.";
}

export function EmeteraiInspector({
  documentTypes,
  mode,
  onRemove,
  onSetDocumentType,
  placement,
}: {
  documentTypes: readonly EmeteraiDocumentType[];
  mode: EmeteraiMode;
  onRemove: () => void;
  onSetDocumentType: (type: EmeteraiDocumentType) => void;
  placement: EmeteraiPlacementView;
}) {
  const typeId = useId();
  const selectedIndex = documentTypes.findIndex(
    (type) =>
      type.kode === placement.documentType &&
      type.nama === placement.documentTypeName,
  );

  return (
    <section aria-label="e-Meterai settings" role="region">
      <div className="px-1">
        <p className="section-eyebrow">Document</p>
        <p className="mt-1 text-base font-extrabold text-(--fg)">e-Meterai</p>
      </div>

      <div className="mt-4 space-y-4">
        <div>
          <label
            className="block px-1 text-[0.8125rem] font-semibold text-(--secondary)"
            htmlFor={typeId}
          >
            Document type
          </label>
          <select
            aria-describedby={`${typeId}-help`}
            className="field-input mt-2"
            id={typeId}
            onChange={(event) => {
              const type = documentTypes[Number(event.target.value)];

              if (type) {
                onSetDocumentType(type);
              }
            }}
            value={selectedIndex < 0 ? "" : String(selectedIndex)}
          >
            {selectedIndex < 0 ? (
              <option disabled value="">
                {placement.documentTypeName}
              </option>
            ) : null}
            {documentTypes.map((type, index) => (
              <option key={`${type.kode}-${type.nama}`} value={String(index)}>
                {type.nama}
              </option>
            ))}
          </select>
          <p
            className="mt-1.5 px-1 text-xs leading-5 text-(--tertiary)"
            id={`${typeId}-help`}
          >
            Peruri records the type with the e-Meterai&apos;s serial number.
          </p>
        </div>

        <div className="space-y-1.5 rounded-xl bg-(--surface) px-3 py-2.5 text-[0.8125rem] leading-5 text-(--secondary)">
          <p>{describeEmeteraiMode(mode)}</p>
          <p>
            One e-Meterai (Rp10.000) per document. Drag it to where it should
            sit; its size is fixed.
          </p>
        </div>

        <Button
          className="w-full bg-(--danger-soft) text-(--danger) hover:bg-[#fbd9d6]"
          onClick={onRemove}
          type="button"
          variant="ghost"
        >
          Remove e-Meterai
        </Button>
      </div>
    </section>
  );
}
