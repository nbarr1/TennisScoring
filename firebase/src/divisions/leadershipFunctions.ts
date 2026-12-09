import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { isAdminRole, parseSeasonId } from '@tennis/shared';
import { assertVerifiedEmail } from '../auth/verifiedEmail';
import { DEMO_UID_PREFIX, isDemoAccount } from '../auth/demoAccount';
import { recalculateRankings } from '../matches/matchFunctions';

if (!getApps().length) initializeApp();

function cleanId(value: unknown, field: string): string {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id || id.includes('/')) {
    throw new HttpsError('invalid-argument', `${field} is required.`);
  }
  return id;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * Adds or removes a division leader.
 *
 * Leadership is `divisions/{id}.leaderIds`: it is what the rules' `isLeader()` and
 * every management callable check. `users/{uid}.role` follows it here, so the apps
 * show the Admin tab to exactly the accounts that lead something: a player made a
 * leader becomes `division_leader`, and a `division_leader` who no longer leads any
 * division goes back to `player`. Admin and app developer roles are never changed.
 *
 * - A leader or admin may make any registered account on the division's roster a
 *   leader. Placeholders can't lead: nobody signs in to them.
 * - A leader may step down. Only an admin may remove another leader, so a co-leader
 *   can't lock the division's founder out.
 * - A division always keeps at least one leader, or disputes and appeals in it would
 *   have nobody to settle them.
 */
export const setDivisionLeader = onCall(async (request) => {
  assertVerifiedEmail(request.auth);
  if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in.');
  const data = (request.data ?? {}) as { divisionId?: unknown; userId?: unknown; leader?: unknown };
  const divisionId = cleanId(data.divisionId, 'divisionId');
  const userId = cleanId(data.userId, 'userId');
  if (typeof data.leader !== 'boolean') {
    throw new HttpsError('invalid-argument', 'leader must be true or false.');
  }
  const makeLeader = data.leader;
  const callerId = request.auth.uid;
  const db = getFirestore();
  const divisionRef = db.collection('divisions').doc(divisionId);
  const callerRef = db.collection('users').doc(callerId);
  const targetRef = db.collection('users').doc(userId);

  const result = await db.runTransaction(async (tx) => {
    const [divisionSnap, callerSnap, targetSnap] = await Promise.all([
      tx.get(divisionRef),
      tx.get(callerRef),
      tx.get(targetRef),
    ]);
    if (!divisionSnap.exists) throw new HttpsError('not-found', 'Division not found.');
    const division = divisionSnap.data() ?? {};
    const leaderIds = stringList(division.leaderIds);
    const playerIds = stringList(division.playerIds);
    const callerIsAdmin = isAdminRole(callerSnap.data()?.role);
    const callerLeads = leaderIds.includes(callerId);
    if (!callerIsAdmin && !callerLeads) {
      throw new HttpsError('permission-denied', 'Only this division\'s leaders can change who leads it.');
    }
    if (!targetSnap.exists) throw new HttpsError('not-found', 'Player not found.');
    const target = targetSnap.data() ?? {};

    if (makeLeader) {
      if (leaderIds.includes(userId)) return { changed: false, role: target.role as string | undefined };
      if (target.isRegistered === false || target.accountDeleted === true || target.mergedIntoUserId) {
        throw new HttpsError(
          'failed-precondition',
          'Only a player with their own account can lead a division. Invite them first.',
        );
      }
      if (!playerIds.includes(userId) && target.divisionId !== divisionId) {
        throw new HttpsError('failed-precondition', 'That player isn\'t in this division.');
      }
      if ((division.isDemo === true) !== userId.startsWith(DEMO_UID_PREFIX)) {
        throw new HttpsError('permission-denied', 'The demo league and real divisions keep separate leaders.');
      }
    } else {
      if (!leaderIds.includes(userId)) return { changed: false, role: target.role as string | undefined };
      if (userId !== callerId && !callerIsAdmin) {
        throw new HttpsError(
          'permission-denied',
          'A leader can step down, but only an app administrator can remove another leader.',
        );
      }
      if (leaderIds.length <= 1) {
        throw new HttpsError(
          'failed-precondition',
          'A division needs at least one leader. Make another player a leader first.',
        );
      }
    }

    // The role follows leadership of any division, so stepping down from one of two
    // divisions keeps division_leader.
    let role = target.role as string | undefined;
    if (!isAdminRole(role)) {
      if (makeLeader) {
        role = 'division_leader';
      } else {
        const stillLeads = await tx.get(
          db.collection('divisions').where('leaderIds', 'array-contains', userId).limit(2),
        );
        const leadsAnother = stillLeads.docs.some((doc) => doc.id !== divisionId);
        role = leadsAnother ? 'division_leader' : 'player';
      }
    }

    tx.update(divisionRef, {
      leaderIds: makeLeader ? FieldValue.arrayUnion(userId) : FieldValue.arrayRemove(userId),
      // A leader is on the roster too, as createDivision puts its founder.
      ...(makeLeader ? { playerIds: FieldValue.arrayUnion(userId) } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (role !== target.role) {
      tx.set(targetRef, { role, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      tx.set(
        db.collection('profiles').doc(userId),
        { id: userId, role, updatedAt: FieldValue.serverTimestamp() },
        { merge: true },
      );
    }
    return { changed: true, role };
  });

  return { success: true, ...result };
});

/**
 * Makes one of the caller's divisions their active one (`users/{uid}.divisionId`),
 * which decides what their dashboard, Matches, and searches show. The rules keep
 * `divisionId` out of the account's own writable fields, so this is the only way a
 * player changes it. Any division whose roster holds the caller qualifies; an admin
 * may pick any division.
 */
export const setActiveDivision = onCall(async (request) => {
  assertVerifiedEmail(request.auth);
  if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in.');
  const divisionId = cleanId((request.data ?? {}).divisionId, 'divisionId');
  const uid = request.auth.uid;
  const db = getFirestore();
  const userRef = db.collection('users').doc(uid);
  const [userSnap, divisionSnap] = await Promise.all([
    userRef.get(),
    db.collection('divisions').doc(divisionId).get(),
  ]);
  if (!divisionSnap.exists) throw new HttpsError('not-found', 'Division not found.');
  const division = divisionSnap.data() ?? {};
  const onRoster =
    stringList(division.playerIds).includes(uid) || stringList(division.leaderIds).includes(uid);
  if (!onRoster && !isAdminRole(userSnap.data()?.role)) {
    throw new HttpsError('permission-denied', 'You aren\'t in that division.');
  }
  if (!onRoster && (division.isDemo === true) !== isDemoAccount(request.auth)) {
    throw new HttpsError('permission-denied', 'The demo league is for demo accounts only.');
  }
  if (userSnap.data()?.divisionId === divisionId) return { success: true, changed: false };

  const batch = db.batch();
  batch.set(userRef, { divisionId, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  batch.set(
    db.collection('profiles').doc(uid),
    { id: uid, divisionId, updatedAt: FieldValue.serverTimestamp() },
    { merge: true },
  );
  await batch.commit();
  return { success: true, changed: true };
});

/**
 * Marks the division's current season (`divisions/{id}.activeSeasonId`), or clears the
 * mark (`seasonId: null`) to follow the calendar again. Both apps open on this season
 * and default new matches to it, so a Spring season with make-up matches in July
 * stays current until a leader moves the division on.
 *
 * Results saved without a `seasonId` count in the current season, so changing it
 * recalculates the whole division.
 */
export const setDivisionCurrentSeason = onCall(async (request) => {
  assertVerifiedEmail(request.auth);
  if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in.');
  const data = (request.data ?? {}) as { divisionId?: unknown; seasonId?: unknown };
  const divisionId = cleanId(data.divisionId, 'divisionId');
  const season = data.seasonId === null ? null : parseSeasonId(data.seasonId);
  if (data.seasonId !== null && !season) {
    throw new HttpsError('invalid-argument', 'seasonId must look like spring-2026, or be null.');
  }
  const uid = request.auth.uid;
  const db = getFirestore();
  const divisionRef = db.collection('divisions').doc(divisionId);
  const [userSnap, divisionSnap] = await Promise.all([
    db.collection('users').doc(uid).get(),
    divisionRef.get(),
  ]);
  if (!divisionSnap.exists) throw new HttpsError('not-found', 'Division not found.');
  const division = divisionSnap.data() ?? {};
  if (!isAdminRole(userSnap.data()?.role) && !stringList(division.leaderIds).includes(uid)) {
    throw new HttpsError('permission-denied', 'Only this division\'s leaders can change its season.');
  }
  const previous = typeof division.activeSeasonId === 'string' ? division.activeSeasonId : null;
  const next = season?.id ?? null;
  if (previous === next) return { success: true, changed: false, seasonId: next };

  await divisionRef.update({
    activeSeasonId: next ?? FieldValue.delete(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  await recalculateRankings(divisionId);
  return { success: true, changed: true, seasonId: next };
});
