import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { assertNotDemoAccount } from '../auth/demoAccount';

if (!getApps().length) initializeApp();

const MAX_BATCH_WRITES = 450;

/**
 * Commits an arbitrary list of Firestore write callbacks in chunks that stay
 * safely under Firestore's 500-operation batch limit.
 */
async function commitChunked(
  db: FirebaseFirestore.Firestore,
  writes: Array<(batch: FirebaseFirestore.WriteBatch) => void>,
): Promise<void> {
  for (let i = 0; i < writes.length; i += MAX_BATCH_WRITES) {
    const batch = db.batch();
    for (const write of writes.slice(i, i + MAX_BATCH_WRITES)) {
      write(batch);
    }
    await batch.commit();
  }
}

/**
 * HTTPS callable: the signed-in user permanently deletes their own account.
 *
 * Division leaders must transfer leadership first — deleting a leader's
 * account would otherwise orphan their division's roster/invite management.
 *
 * Personal data (name, email, phone, contact preferences, availability, FCM
 * tokens) is scrubbed from users/{uid} and profiles/{uid}; the doc itself is
 * kept (rather than deleted) so historical match/ranking records that
 * reference the uid keep resolving to a "Deleted User" placeholder instead
 * of a dangling reference.
 */
export const deleteAccount = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be signed in');
  }
  assertNotDemoAccount(request.auth, 'delete demo accounts');

  const uid = request.auth.uid;
  const db = getFirestore();

  const [userSnap, leaderDivisionsSnap] = await Promise.all([
    db.collection('users').doc(uid).get(),
    db.collection('divisions').where('leaderIds', 'array-contains', uid).get(),
  ]);

  if (!leaderDivisionsSnap.empty) {
    throw new HttpsError(
      'failed-precondition',
      'Transfer division leadership to another player before deleting your account.',
    );
  }

  const user = userSnap.data();
  const divisionId = typeof user?.divisionId === 'string' ? user.divisionId : undefined;
  const now = Date.now();

  const writes: Array<(batch: FirebaseFirestore.WriteBatch) => void> = [];

  writes.push((batch) =>
    batch.set(
      db.collection('users').doc(uid),
      {
        displayName: 'Deleted User',
        email: `deleted-${uid}@deleted.tennisleague.app`,
        phone: FieldValue.delete(),
        avatarUrl: FieldValue.delete(),
        contactPreferences: { allowEmail: false, allowSMS: false, allowInApp: false },
        availability: FieldValue.delete(),
        fcmTokens: [],
        blockedUserIds: FieldValue.delete(),
        divisionId: FieldValue.delete(),
        isRegistered: false,
        accountDeleted: true,
        deletedAt: now,
        updatedAt: now,
      },
      { merge: true },
    ),
  );

  writes.push((batch) =>
    batch.set(
      db.collection('profiles').doc(uid),
      {
        displayName: 'Deleted User',
        avatarUrl: FieldValue.delete(),
        contactEmail: FieldValue.delete(),
        contactPhone: FieldValue.delete(),
        updatedAt: now,
      },
      { merge: true },
    ),
  );

  // Detach from every division the account is rostered in, not only the
  // active one: a player can belong to several, and the others kept listing a
  // deleted account on their rosters and in their group chats.
  const [rosteredDivisions, channels] = await Promise.all([
    db.collection('divisions').where('playerIds', 'array-contains', uid).get(),
    db.collection('channels').where('participantIds', 'array-contains', uid).get(),
  ]);
  const divisionIds = new Set([
    ...rosteredDivisions.docs.map((doc) => doc.id),
    ...(divisionId ? [divisionId] : []),
  ]);
  for (const id of divisionIds) {
    writes.push((batch) =>
      batch.update(db.collection('divisions').doc(id), {
        playerIds: FieldValue.arrayRemove(uid),
        updatedAt: FieldValue.serverTimestamp(),
      }),
    );
  }
  // Division group chats only. Direct conversations are left intact so the
  // other participant keeps their history.
  channels.docs
    .filter((doc) => doc.data().type === 'division')
    .forEach((doc) =>
      writes.push((batch) => batch.update(doc.ref, { participantIds: FieldValue.arrayRemove(uid) })),
    );

  // Every membership the account ever held, removed ones included, so the email and phone
  // copies older writes left on them are scrubbed too. Divisions the account has already
  // left are found through its memberships, since it is no longer in their playerIds.
  const memberships = await findAccountMemberships(db, uid, divisionIds);
  memberships.forEach((doc) => {
    const status = doc.data().status;
    writes.push((batch) =>
      batch.set(
        doc.ref,
        {
          ...(status === 'active' || status === 'waitlisted'
            ? { status: 'removed', removedAt: FieldValue.serverTimestamp() }
            : {}),
          emailSnapshot: FieldValue.delete(),
          phoneSnapshot: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      ),
    );
  });
  const contactDivisionIds = new Set([
    ...divisionIds,
    ...memberships.map((doc) => doc.ref.parent.parent?.id).filter((id): id is string => !!id),
  ]);
  contactDivisionIds.forEach((id) =>
    writes.push((batch) =>
      batch.delete(db.collection('divisions').doc(id).collection('memberContacts').doc(uid)),
    ),
  );

  await commitChunked(db, writes);

  // Best-effort removal of uploaded avatar images so PII doesn't linger in Storage.
  try {
    await getStorage().bucket().deleteFiles({ prefix: `avatars/${uid}/` });
  } catch (error) {
    logger.warn('deleteAccount: failed to delete avatar files from Storage', {
      uid,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }

  await getAuth().deleteUser(uid);

  return { success: true };
});

/**
 * The account's membership documents in every division. The collection-group query
 * needs the `memberships.userId` collection-group index in firestore.indexes.json;
 * until that index is deployed it fails, and this falls back to the divisions the
 * account is known to be in, so deletion never breaks on a missing index.
 */
async function findAccountMemberships(
  db: FirebaseFirestore.Firestore,
  uid: string,
  divisionIds: Set<string>,
): Promise<FirebaseFirestore.QueryDocumentSnapshot[]> {
  const byPath = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
  const perDivision = await Promise.all(
    [...divisionIds].map((id) =>
      db.collection('divisions').doc(id).collection('memberships').where('userId', '==', uid).get(),
    ),
  );
  perDivision.flatMap((snap) => snap.docs).forEach((doc) => byPath.set(doc.ref.path, doc));
  try {
    const everywhere = await db.collectionGroup('memberships').where('userId', '==', uid).get();
    everywhere.docs.forEach((doc) => byPath.set(doc.ref.path, doc));
  } catch (error) {
    logger.warn('deleteAccount: collection-group membership lookup failed; scrubbed known divisions only', {
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
  return [...byPath.values()];
}
