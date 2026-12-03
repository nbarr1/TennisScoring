import * as functions from 'firebase-functions/v2';
import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { profileContactFields } from '@tennis/shared';

if (!getApps().length) initializeApp();

/**
 * Brings `profiles/{uid}.contactEmail` and `contactPhone` in line with the user's
 * private document: the email while they allow email, the phone while they allow texts
 * and calls (`profileContactFields()`). Division players read profiles, so this is what
 * lets an opponent reach them to schedule a match. The rules keep both fields out of
 * the profile's client-writable list, so a player can share only their own details,
 * and only through their contact preferences.
 *
 * The user document is read again rather than taken from the event, so two saves in
 * quick succession can't leave the profile on the older one when triggers run out of
 * order. A user with no profile document is skipped; the next write after the profile
 * exists fills it in.
 */
export async function syncProfileContactFor(uid: string): Promise<'updated' | 'unchanged' | 'no-profile'> {
  const db = getFirestore();
  const profileRef = db.collection('profiles').doc(uid);
  const [userSnap, profileSnap] = await Promise.all([
    db.collection('users').doc(uid).get(),
    profileRef.get(),
  ]);
  if (!profileSnap.exists) return 'no-profile';

  const wanted = profileContactFields(userSnap.data());
  const profile = profileSnap.data() ?? {};
  const update: Record<string, unknown> = {};
  for (const key of ['contactEmail', 'contactPhone'] as const) {
    const next = wanted[key];
    if (next === profile[key]) continue;
    update[key] = next ?? FieldValue.delete();
  }
  if (Object.keys(update).length === 0) return 'unchanged';

  await profileRef.update({ ...update, updatedAt: Date.now() });
  return 'updated';
}

export const syncProfileContact = functions.firestore.onDocumentWritten(
  'users/{userId}',
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    const beforeFields = profileContactFields(before);
    const afterFields = profileContactFields(after);
    if (
      before &&
      beforeFields.contactEmail === afterFields.contactEmail &&
      beforeFields.contactPhone === afterFields.contactPhone
    ) {
      return;
    }
    await syncProfileContactFor(event.params.userId);
  },
);
