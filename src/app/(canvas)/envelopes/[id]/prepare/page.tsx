import { notFound, redirect } from "next/navigation";

import { PrepareLiveShell } from "@/components/envelopes/prepare-live-shell";
import { getAuthSession } from "@/lib/auth/server";
import { getDb } from "@/lib/db/connection";
import {
  getEmeteraiEditorStateForUser,
  type EmeteraiEditorState,
} from "@/lib/emeterai-placement";
import { getPrepareEnvelopeDataForUser } from "@/lib/envelopes";

type PrepareEnvelopePageProps = {
  params: Promise<{
    id: string;
  }>;
};

export default async function PrepareEnvelopePage({
  params,
}: PrepareEnvelopePageProps) {
  const { id } = await params;
  let record: Awaited<ReturnType<typeof getPrepareEnvelopeDataForUser>> = null;
  let emeterai: EmeteraiEditorState | null = null;
  let initialState: "error" | undefined;
  const session = await getAuthSession();

  try {
    record = session
      ? await getPrepareEnvelopeDataForUser(session.user.id, id, {
          database: getDb(),
        })
      : null;
    // Null unless e-Meterai is set up on this site.
    emeterai =
      session && record
        ? await getEmeteraiEditorStateForUser(session.user.id, id, {
            database: getDb(),
          })
        : null;
  } catch {
    initialState = "error";
  }

  if (!initialState) {
    if (!record) {
      notFound();
    }

    if (record.status !== "draft") {
      redirect(`/envelopes/${id}`);
    }

    if (record.signers.length === 0) {
      redirect(`/envelopes/${id}/signers`);
    }
  }

  return (
    <PrepareLiveShell
      emeterai={emeterai}
      envelopeId={id}
      initialState={initialState}
      key={id}
      record={record ?? undefined}
    />
  );
}
