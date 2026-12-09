import * as functions from 'firebase-functions/v2';
import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';

if (!getApps().length) initializeApp();

function rosterOf(data: FirebaseFirestore.DocumentData | undefined): Set<string> {
  const ids = new Set<string>();
  for (const key of ['playerIds', 'leaderIds'] as const) {
    const list = data?.[key];
    if (Array.isArray(list)) list.forEach((id) => typeof id === 'string' && ids.add(id));
  }
  return ids;
}

/** The ids that joined and left a division's roster between two versions of it. */
export function rosterChanges(
  before: FirebaseFirestore.DocumentData | undefined,
  after: FirebaseFirestore.DocumentData | undefined,
): { added: string[]; removed: string[] } {
  const was = rosterOf(before);
  const now = rosterOf(after);
  return {
    added: [...now].filter((id) => !was.has(id)),
    removed: [...was].filter((id) => !now.has(id)),
  };
}

async function applyToProfile(uid: string, divisionId: string, add: boolean): Promise<void> {
  try {
    await getFirestore()
      .collection('profiles')
      .doc(uid)
      .update({ divisionIds: add ? FieldValue.arrayUnion(divisionId) : FieldValue.arrayRemove(divisionId) });
  } catch (error) {
    // A placeholder or an old account may have no profile yet. Creating one here would
    // leave a profile with no name, so it is skipped; backfillMissingProfiles and the
    // backfill-profile-divisions script fill it in.
    if ((error as { code?: number }).code === 5) return;
    throw error;
  }
}

/**
 * Keeps `profiles/{uid}.divisionIds` equal to the divisions whose roster (`playerIds`
 * or `leaderIds`) holds the account. The profile rules let players who share any of
 * these divisions read the profile, so a player whose active division is another one
 * still has their name and shared contact details visible to the opponents and
 * leaders of every division they play in.
 *
 * `retry: true` is safe: arrayUnion and arrayRemove are idempotent.
 */
export const syncProfileDivisions = functions.firestore.onDocumentWritten(
  { document: 'divisions/{divisionId}', retry: true },
  async (event) => {
    const divisionId = event.params.divisionId;
    const { added, removed } = rosterChanges(event.data?.before.data(), event.data?.after.data());
    if (!added.length && !removed.length) return;
    await Promise.all([
      ...added.map((uid) => applyToProfile(uid, divisionId, true)),
      ...removed.map((uid) => applyToProfile(uid, divisionId, false)),
    ]);
    logger.info('Synced profile divisions', { divisionId, added: added.length, removed: removed.length });
  },
);
