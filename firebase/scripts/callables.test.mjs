// Tests for callables the pre-release review found untested: live scoring
// (`scoreMatchPoint`), account deletion (`deleteAccount`), and invite
// acceptance (`acceptInvite`). Run by `pnpm test:functions` after
// functions.test.mjs, against the same Firestore and Storage emulators and the
// same built bundle, with --test-concurrency=1 so the two files never clear
// the emulator under each other.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, beforeEach, describe, it } from 'node:test';

const PROJECT_ID = 'demo-tennis-functions';
process.env.GCLOUD_PROJECT = PROJECT_ID;
process.env.FIREBASE_CONFIG = JSON.stringify({
  projectId: PROJECT_ID,
  storageBucket: `${PROJECT_ID}.appspot.com`,
});
process.env.FIRESTORE_EMULATOR_HOST ??= '127.0.0.1:8080';
process.env.FIREBASE_STORAGE_EMULATOR_HOST ??= '127.0.0.1:9199';

const require = createRequire(import.meta.url);
// firebase-admin is external to the bundle, so patching Auth here reaches the
// instance deleteAccount uses. No Auth emulator runs, so deleteUser is stubbed.
const { getFirestore } = require('firebase-admin/firestore');
const { Auth } = require('firebase-admin/auth');
const functions = require('../lib/index.js');

const DIVISION = 'divA';
const SEASON = '2026-H2';
const db = getFirestore();

const authFor = (uid, email = `${uid}@example.com`) => ({
  uid,
  token: { email, email_verified: true },
});
const call = (fn, data, auth) => functions[fn].run({ auth, data, rawRequest: {} });

async function clearFirestore() {
  const res = await fetch(
    `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  assert.ok(res.ok, `could not clear the Firestore emulator: ${res.status}`);
}

async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

const get = async (path) => (await db.doc(path).get()).data();

before(() => {
  assert.equal(typeof functions.scoreMatchPoint?.run, 'function', 'build lib/index.js first (pnpm build)');
});

beforeEach(clearFirestore);

after(clearFirestore);

describe('scoreMatchPoint', () => {
  const FORMAT = { setsToWin: 2, gamesPerSet: 6, tiebreakAt: 6, finalSetTiebreak: true };
  const freshScore = () => ({
    sets: [{ setNumber: 0, player1Games: 0, player2Games: 0 }],
    currentSet: 0,
    currentGame: { player1: '0', player2: '0' },
    isTiebreak: false,
    server: 'player1',
    serviceSide: 'deuce',
    player1SetsWon: 0,
    player2SetsWon: 0,
  });
  // player1 leads 6-0, 5-0, 40-0 and serves: the next player1 point ends it.
  const matchPointScore = () => ({
    sets: [
      { setNumber: 0, player1Games: 6, player2Games: 0, winner: 'player1' },
      { setNumber: 1, player1Games: 5, player2Games: 0 },
    ],
    currentSet: 1,
    currentGame: { player1: '40', player2: '0' },
    isTiebreak: false,
    server: 'player1',
    serviceSide: 'advantage',
    player1SetsWon: 1,
    player2SetsWon: 0,
  });

  async function seedMatch(overrides = {}) {
    await db.collection('matches').doc('m1').set({
      divisionId: DIVISION,
      seasonId: SEASON,
      player1Id: 'p1',
      player2Id: 'p2',
      player1Name: 'p1',
      player2Name: 'p2',
      playerIds: ['p1', 'p2'],
      format: FORMAT,
      status: 'in_progress',
      liveScore: freshScore(),
      stats: { player1: {}, player2: {} },
      advancedStatsEnabled: false,
      tipsEnabled: false,
      source: 'live',
      isDivisionMatch: true,
      createdBy: 'p1',
      createdAt: 1,
      startedAt: Date.now() - 60_000,
      ...overrides,
    });
  }

  const score = (scorer, auth = authFor('p1'), extra = {}) =>
    call('scoreMatchPoint', { matchId: 'm1', scorer, ...extra }, auth);

  it('applies a point and keeps an undo snapshot', async () => {
    await seedMatch();
    const result = await score('player1', authFor('p1'), { pointId: 'pt-1' });
    assert.deepEqual(result.nextScore.currentGame, { player1: '15', player2: '0' });
    const stored = await get('matches/m1');
    assert.deepEqual(stored.liveScore.currentGame, { player1: '15', player2: '0' });
    assert.deepEqual(stored.undoSnapshot.liveScore.currentGame, { player1: '0', player2: '0' });
    assert.equal(stored.undoSnapshot.status, 'in_progress');
    assert.equal(stored.lastPointId, 'pt-1');
    assert.equal(stored.stats.player1.servicePointsWon, 1);
    assert.equal(stored.stats.player2.receivingPointsTotal, 1);
  });

  it('lets the opponent score too', async () => {
    await seedMatch();
    const result = await score('player2', authFor('p2'));
    assert.deepEqual(result.nextScore.currentGame, { player1: '0', player2: '15' });
  });

  it('answers a retried point with the current score instead of scoring it twice', async () => {
    await seedMatch();
    await score('player1', authFor('p1'), { pointId: 'pt-1' });
    const retry = await score('player1', authFor('p1'), { pointId: 'pt-1' });
    assert.deepEqual(retry.nextScore.currentGame, { player1: '15', player2: '0' });
    assert.deepEqual(retry.tips, []);
    const stored = await get('matches/m1');
    assert.deepEqual(stored.liveScore.currentGame, { player1: '15', player2: '0' });
  });

  it('scores a new point id after a retry', async () => {
    await seedMatch();
    await score('player1', authFor('p1'), { pointId: 'pt-1' });
    await score('player1', authFor('p1'), { pointId: 'pt-1' });
    await score('player1', authFor('p1'), { pointId: 'pt-2' });
    const stored = await get('matches/m1');
    assert.deepEqual(stored.liveScore.currentGame, { player1: '30', player2: '0' });
    assert.equal(stored.lastPointId, 'pt-2');
  });

  it('clears lastPointId when a point arrives without one', async () => {
    await seedMatch({ lastPointId: 'old' });
    await score('player1');
    const stored = await get('matches/m1');
    assert.equal(stored.lastPointId, undefined);
  });

  it('ends the match on match point and answers its retry with the winner', async () => {
    await seedMatch({ liveScore: matchPointScore() });
    const result = await score('player1', authFor('p1'), { pointId: 'last' });
    assert.equal(result.matchWinner, 'player1');
    const stored = await get('matches/m1');
    assert.equal(stored.status, 'pending_report');
    assert.equal(stored.winner, 'player1');
    assert.equal(typeof stored.completedAt, 'number');
    assert.ok(stored.matchDurationMs >= 0);
    assert.equal(stored.liveScore.player1SetsWon, 2);

    // The reply was lost and the client sends the same point again. The match
    // is no longer in progress, but the retry still gets the result.
    const retry = await score('player1', authFor('p1'), { pointId: 'last' });
    assert.equal(retry.matchWinner, 'player1');
    assert.equal((await get('matches/m1')).liveScore.player1SetsWon, 2);
  });

  it('refuses a player who is not in the match', async () => {
    await seedMatch();
    await rejectsWithCode(score('player1', authFor('stranger')), 'permission-denied');
    assert.deepEqual((await get('matches/m1')).liveScore.currentGame, { player1: '0', player2: '0' });
  });

  it('lets either partner on a doubles side score', async () => {
    await seedMatch({
      matchType: 'doubles',
      side1: { playerIds: ['p1', 'p3'], displayName: 'p1 / p3' },
      side2: { playerIds: ['p2', 'p4'], displayName: 'p2 / p4' },
      playerIds: ['p1', 'p3', 'p2', 'p4'],
    });
    const result = await score('player2', authFor('p4'));
    assert.deepEqual(result.nextScore.currentGame, { player1: '0', player2: '15' });
  });

  it('refuses a match that is not scheduled or in progress', async () => {
    await seedMatch({ status: 'completed', liveScore: matchPointScore() });
    await rejectsWithCode(score('player1', authFor('p1'), { pointId: 'new' }), 'failed-precondition');
  });

  it('reports a missing match', async () => {
    await rejectsWithCode(score('player1'), 'not-found');
  });

  it('validates its input', async () => {
    await seedMatch();
    await rejectsWithCode(score('player3'), 'invalid-argument');
    await rejectsWithCode(score('player1', authFor('p1'), { pointAttribution: 'let' }), 'invalid-argument');
    await rejectsWithCode(score('player1', authFor('p1'), { pointId: 'x'.repeat(65) }), 'invalid-argument');
    await rejectsWithCode(score('player1', authFor('p1'), { pointId: '' }), 'invalid-argument');
    await rejectsWithCode(call('scoreMatchPoint', { scorer: 'player1' }, authFor('p1')), 'invalid-argument');
  });

  it('requires a verified, signed-in caller', async () => {
    await seedMatch();
    await rejectsWithCode(call('scoreMatchPoint', { matchId: 'm1', scorer: 'player1' }, undefined), 'unauthenticated');
    await rejectsWithCode(
      score('player1', { uid: 'p1', token: { email: 'p1@example.com', email_verified: false } }),
      'permission-denied',
    );
  });
});

describe('deleteAccount', () => {
  let deletedUids;
  let originalDeleteUser;

  before(() => {
    originalDeleteUser = Auth.prototype.deleteUser;
    Auth.prototype.deleteUser = async (uid) => {
      deletedUids.push(uid);
    };
  });
  after(() => {
    Auth.prototype.deleteUser = originalDeleteUser;
  });
  beforeEach(() => {
    deletedUids = [];
  });

  async function seed() {
    const batch = db.batch();
    batch.set(db.doc(`divisions/${DIVISION}`), { name: 'A', leaderIds: ['leader'], playerIds: ['p1', 'p2'] });
    batch.set(db.doc('divisions/divB'), { name: 'B', leaderIds: ['leader'], playerIds: ['p1'] });
    batch.set(db.doc('users/p1'), {
      id: 'p1',
      displayName: 'Pat One',
      email: 'p1@example.com',
      phone: '+15550100',
      avatarUrl: 'https://example.com/a.png',
      availability: { slots: [] },
      fcmTokens: ['token-1'],
      blockedUserIds: ['p2'],
      role: 'player',
      divisionId: DIVISION,
      isRegistered: true,
    });
    batch.set(db.doc('profiles/p1'), { id: 'p1', displayName: 'Pat One', avatarUrl: 'https://example.com/a.png' });
    batch.set(db.doc('users/leader'), { id: 'leader', displayName: 'Lee', role: 'division_leader', divisionId: DIVISION });
    batch.set(db.doc('channels/group'), { type: 'division', divisionId: DIVISION, participantIds: ['leader', 'p1', 'p2'] });
    batch.set(db.doc('channels/dm'), { type: 'direct', participantIds: ['p1', 'p2'] });
    for (const [division, id, status] of [
      [DIVISION, 'm-active', 'active'],
      [DIVISION, 'm-wait', 'waitlisted'],
      ['divB', 'm-b', 'active'],
      [DIVISION, 'm-old', 'removed'],
    ]) {
      batch.set(db.doc(`divisions/${division}/memberships/${id}`), {
        userId: 'p1',
        divisionId: division,
        seasonId: SEASON,
        divisionLevelId: 'L1',
        status,
      });
    }
    batch.set(db.doc(`divisions/${DIVISION}/memberships/other`), {
      userId: 'p2',
      divisionId: DIVISION,
      seasonId: SEASON,
      divisionLevelId: 'L1',
      status: 'active',
    });
    batch.set(db.doc('matches/history'), { divisionId: DIVISION, player1Id: 'p1', player2Id: 'p2', playerIds: ['p1', 'p2'] });
    await batch.commit();
  }

  it('scrubs personal data and keeps the documents', async () => {
    await seed();
    const result = await call('deleteAccount', {}, authFor('p1'));
    assert.deepEqual(result, { success: true });

    const user = await get('users/p1');
    assert.equal(user.displayName, 'Deleted User');
    assert.equal(user.email, 'deleted-p1@deleted.tennisleague.app');
    for (const field of ['phone', 'avatarUrl', 'availability', 'blockedUserIds', 'divisionId']) {
      assert.equal(user[field], undefined, `${field} is removed`);
    }
    assert.deepEqual(user.fcmTokens, []);
    assert.equal(user.accountDeleted, true);
    assert.equal(user.isRegistered, false);
    assert.equal(typeof user.deletedAt, 'number');

    const profile = await get('profiles/p1');
    assert.equal(profile.displayName, 'Deleted User');
    assert.equal(profile.avatarUrl, undefined);

    // Match history keeps pointing at the same uid.
    assert.equal((await get('matches/history')).player1Id, 'p1');
    assert.deepEqual(deletedUids, ['p1']);
  });

  it('leaves every division roster and group chat, and keeps direct conversations', async () => {
    await seed();
    await call('deleteAccount', {}, authFor('p1'));

    assert.deepEqual((await get(`divisions/${DIVISION}`)).playerIds, ['p2']);
    assert.deepEqual((await get('divisions/divB')).playerIds, []);
    assert.deepEqual((await get('channels/group')).participantIds, ['leader', 'p2']);
    assert.deepEqual((await get('channels/dm')).participantIds, ['p1', 'p2']);
  });

  it('archives rostered memberships in every division and leaves other players alone', async () => {
    await seed();
    await call('deleteAccount', {}, authFor('p1'));

    for (const path of [
      `divisions/${DIVISION}/memberships/m-active`,
      `divisions/${DIVISION}/memberships/m-wait`,
      'divisions/divB/memberships/m-b',
    ]) {
      const membership = await get(path);
      assert.equal(membership.status, 'removed', path);
      assert.ok(membership.removedAt, `${path} records when`);
    }
    assert.equal((await get(`divisions/${DIVISION}/memberships/m-old`)).removedAt, undefined);
    assert.equal((await get(`divisions/${DIVISION}/memberships/other`)).status, 'active');
  });

  it('blocks a division leader and changes nothing', async () => {
    await seed();
    await rejectsWithCode(call('deleteAccount', {}, authFor('leader')), 'failed-precondition');
    assert.equal((await get('users/leader')).displayName, 'Lee');
    assert.deepEqual((await get('channels/group')).participantIds, ['leader', 'p1', 'p2']);
    assert.deepEqual(deletedUids, []);
  });

  it('requires a signed-in caller', async () => {
    await rejectsWithCode(call('deleteAccount', {}, undefined), 'unauthenticated');
    assert.deepEqual(deletedUids, []);
  });
});

describe('acceptInvite', () => {
  const NEW_UID = 'newUid';
  const EMAIL = 'new.player@example.com';
  const accept = (token = 'tok', auth = authFor(NEW_UID, EMAIL)) => call('acceptInvite', { token }, auth);

  async function seed({ invite = {}, placeholder = true } = {}) {
    const batch = db.batch();
    batch.set(db.doc(`divisions/${DIVISION}`), {
      name: 'A',
      leaderIds: ['leader'],
      playerIds: placeholder ? ['p1', 'ph'] : ['p1'],
    });
    batch.set(db.doc('users/leader'), { id: 'leader', displayName: 'Lee', role: 'division_leader', divisionId: DIVISION });
    batch.set(db.doc('users/p1'), { id: 'p1', displayName: 'p1', email: 'p1@example.com', role: 'player', divisionId: DIVISION });
    batch.set(db.doc(`divisions/${DIVISION}/levels/L1`), {
      id: 'L1',
      divisionId: DIVISION,
      seasonId: SEASON,
      name: 'L1',
      matchType: 'singles',
    });
    if (placeholder) {
      batch.set(db.doc('users/ph'), {
        id: 'ph',
        displayName: 'New Player',
        email: EMAIL,
        role: 'player',
        divisionId: DIVISION,
        isRegistered: false,
      });
      batch.set(db.doc(`divisions/${DIVISION}/memberships/${SEASON}_L1_ph`), {
        id: `${SEASON}_L1_ph`,
        divisionId: DIVISION,
        seasonId: SEASON,
        divisionLevelId: 'L1',
        userId: 'ph',
        role: 'player',
        status: 'waitlisted',
        source: 'placeholder',
        assignedBy: 'leader',
        displayNameSnapshot: 'New Player',
        emailSnapshot: EMAIL,
      });
      batch.set(db.doc('matches/played'), {
        divisionId: DIVISION,
        seasonId: SEASON,
        divisionLevelId: 'L1',
        player1Id: 'p1',
        player2Id: 'ph',
        player1Name: 'p1',
        player2Name: 'New Player',
        playerIds: ['p1', 'ph'],
        status: 'completed',
        winner: 'player2',
        isDivisionMatch: true,
        format: { setsToWin: 2, gamesPerSet: 6, tiebreakAt: 6, finalSetTiebreak: true },
        liveScore: {
          sets: [
            { setNumber: 0, player1Games: 2, player2Games: 6, winner: 'player2' },
            { setNumber: 1, player1Games: 3, player2Games: 6, winner: 'player2' },
          ],
          currentSet: 1,
          currentGame: { player1: '0', player2: '0' },
          isTiebreak: false,
          server: 'player1',
          serviceSide: 'deuce',
          player1SetsWon: 0,
          player2SetsWon: 2,
        },
        createdAt: 1,
        completedAt: 2,
      });
    }
    batch.set(db.doc('invites/tok'), {
      email: EMAIL,
      name: 'New Player',
      divisionId: DIVISION,
      accepted: false,
      expiresAt: Date.now() + 86_400_000,
      ...invite,
    });
    await batch.commit();
  }

  it('registers the account and joins the invite division', async () => {
    await seed({ placeholder: false });
    await db.doc('channels/chat').set({ type: 'division', divisionId: DIVISION, participantIds: ['leader', 'p1'] });
    assert.deepEqual(await accept(), { success: true });
    assert.ok((await get('channels/chat')).participantIds.includes(NEW_UID), 'joins the division chat');

    const invite = await get('invites/tok');
    assert.equal(invite.accepted, true);
    assert.equal(invite.acceptedBy, NEW_UID);
    const user = await get(`users/${NEW_UID}`);
    assert.equal(user.divisionId, DIVISION);
    assert.equal(user.email, EMAIL);
    assert.equal(user.isRegistered, true);
    assert.equal(user.role, 'player');
    assert.equal(user.displayName, 'New Player');
    assert.equal((await get(`profiles/${NEW_UID}`)).displayName, 'New Player');
    assert.ok((await get(`divisions/${DIVISION}`)).playerIds.includes(NEW_UID));
  });

  it('hands a placeholder its matches and memberships, then marks it merged', async () => {
    await seed();
    await accept();

    const played = await get('matches/played');
    assert.equal(played.player2Id, NEW_UID);
    assert.deepEqual(played.playerIds, ['p1', NEW_UID]);
    assert.equal(played.player2Name, 'New Player');

    const moved = await get(`divisions/${DIVISION}/memberships/${SEASON}_L1_${NEW_UID}`);
    assert.equal(moved.userId, NEW_UID);
    assert.equal(moved.status, 'waitlisted', 'a waitlisted placeholder stays waitlisted');
    const old = await get(`divisions/${DIVISION}/memberships/${SEASON}_L1_ph`);
    assert.equal(old.status, 'removed');
    assert.equal(old.mergedIntoUserId, NEW_UID);

    const placeholder = await get('users/ph');
    assert.equal(placeholder.mergedIntoUserId, NEW_UID);
    assert.equal(placeholder.divisionId, null);
    const division = await get(`divisions/${DIVISION}`);
    assert.ok(division.playerIds.includes(NEW_UID));
    assert.ok(!division.playerIds.includes('ph'), 'the placeholder leaves the roster');

    // The moved result is recalculated under the new account.
    const rankings = await db.collection(`divisions/${DIVISION}/rankings`).get();
    const userIds = rankings.docs.map((d) => d.data().userId);
    assert.ok(userIds.includes(NEW_UID), `rankings list the new account: ${userIds}`);
    assert.ok(!userIds.includes('ph'), 'and not the placeholder');
  });

  it('keeps the existing name and role of a complete account', async () => {
    await seed({ placeholder: false });
    await db.doc(`users/${NEW_UID}`).set({
      id: NEW_UID,
      displayName: 'Chosen Name',
      email: EMAIL,
      role: 'app_developer',
      createdAt: 1,
      contactPreferences: { allowEmail: true, allowSMS: false, allowInApp: true },
      fcmTokens: [],
      tipsEnabled: true,
      isRegistered: true,
    });
    await accept();
    const user = await get(`users/${NEW_UID}`);
    assert.equal(user.displayName, 'Chosen Name');
    assert.equal(user.role, 'app_developer');
  });

  it('refuses an invite for another email address', async () => {
    await seed({ placeholder: false });
    await rejectsWithCode(accept('tok', authFor(NEW_UID, 'someone.else@example.com')), 'permission-denied');
    assert.equal((await get('invites/tok')).accepted, false);
    assert.equal(await get(`users/${NEW_UID}`), undefined);
  });

  it('matches the invite email regardless of case', async () => {
    await seed({ placeholder: false });
    await accept('tok', authFor(NEW_UID, 'New.Player@Example.com'));
    assert.equal((await get('invites/tok')).accepted, true);
  });

  it('accepts an invite once', async () => {
    await seed({ placeholder: false });
    await accept();
    await rejectsWithCode(accept(), 'already-exists');
  });

  it('refuses an expired invite', async () => {
    await seed({ placeholder: false, invite: { expiresAt: Date.now() - 1000 } });
    await rejectsWithCode(accept(), 'failed-precondition');
    assert.equal((await get('invites/tok')).accepted, false);
  });

  it('reports an unknown token and requires one', async () => {
    await rejectsWithCode(accept('missing'), 'not-found');
    await rejectsWithCode(accept('   '), 'invalid-argument');
  });

  it('rate-limits repeated attempts on one token', async () => {
    for (let i = 0; i < 5; i += 1) {
      await rejectsWithCode(accept('missing'), 'not-found');
    }
    await rejectsWithCode(accept('missing'), 'resource-exhausted');
  });
});

describe('setDivisionLeader', () => {
  const setLeader = (userId, leader, caller = 'leader') =>
    call('setDivisionLeader', { divisionId: DIVISION, userId, leader }, authFor(caller));

  beforeEach(async () => {
    const batch = db.batch();
    batch.set(db.doc(`divisions/${DIVISION}`), { name: 'A', leaderIds: ['leader'], playerIds: ['leader', 'p1', 'ph'] });
    batch.set(db.doc('divisions/divB'), { name: 'B', leaderIds: ['p2'], playerIds: ['p2'] });
    batch.set(db.doc('users/leader'), { id: 'leader', role: 'division_leader', divisionId: DIVISION });
    batch.set(db.doc('users/p1'), { id: 'p1', role: 'player', divisionId: DIVISION });
    batch.set(db.doc('users/p2'), { id: 'p2', role: 'division_leader', divisionId: 'divB' });
    batch.set(db.doc('users/ph'), { id: 'ph', role: 'player', divisionId: DIVISION, isRegistered: false });
    batch.set(db.doc('users/admin'), { id: 'admin', role: 'admin', divisionId: null });
    await batch.commit();
  });

  it('makes a rostered player a leader and raises their role', async () => {
    await setLeader('p1', true);
    assert.deepEqual((await get(`divisions/${DIVISION}`)).leaderIds.sort(), ['leader', 'p1']);
    assert.equal((await get('users/p1')).role, 'division_leader');
    assert.equal((await get('profiles/p1')).role, 'division_leader');
  });

  it('lets a leader step down once another leads, and lowers a role that leads nothing', async () => {
    await rejectsWithCode(setLeader('leader', false), 'failed-precondition');
    await setLeader('p1', true);
    await setLeader('leader', false);
    assert.deepEqual((await get(`divisions/${DIVISION}`)).leaderIds, ['p1']);
    assert.equal((await get('users/leader')).role, 'player');
  });

  it('keeps division_leader for someone who still leads another division', async () => {
    await db.doc(`divisions/${DIVISION}`).update({ leaderIds: ['leader', 'p2'], playerIds: ['leader', 'p1', 'ph', 'p2'] });
    await setLeader('p2', false, 'p2');
    assert.equal((await get('users/p2')).role, 'division_leader');
  });

  it('lets only an admin remove another leader', async () => {
    await setLeader('p1', true);
    await rejectsWithCode(setLeader('leader', false, 'p1'), 'permission-denied');
    await setLeader('leader', false, 'admin');
    assert.deepEqual((await get(`divisions/${DIVISION}`)).leaderIds, ['p1']);
  });

  it('never changes an admin role', async () => {
    await db.doc(`divisions/${DIVISION}`).update({ playerIds: ['leader', 'p1', 'ph', 'admin'] });
    await setLeader('admin', true);
    assert.equal((await get('users/admin')).role, 'admin');
  });

  it('refuses placeholders, outsiders, and callers who do not lead', async () => {
    await rejectsWithCode(setLeader('ph', true), 'failed-precondition');
    await rejectsWithCode(setLeader('p2', true), 'failed-precondition');
    await rejectsWithCode(setLeader('p1', true, 'p1'), 'permission-denied');
  });
});

describe('setActiveDivision', () => {
  const activate = (divisionId, caller = 'p1') => call('setActiveDivision', { divisionId }, authFor(caller));

  beforeEach(async () => {
    const batch = db.batch();
    batch.set(db.doc(`divisions/${DIVISION}`), { name: 'A', leaderIds: ['leader'], playerIds: ['leader', 'p1'] });
    batch.set(db.doc('divisions/divB'), { name: 'B', leaderIds: ['p2'], playerIds: ['p2', 'p1'] });
    batch.set(db.doc('divisions/divC'), { name: 'C', leaderIds: ['p2'], playerIds: ['p2'] });
    batch.set(db.doc('users/p1'), { id: 'p1', role: 'player', divisionId: DIVISION });
    batch.set(db.doc('users/admin'), { id: 'admin', role: 'admin', divisionId: null });
    await batch.commit();
  });

  it('switches to another division whose roster holds the caller', async () => {
    await activate('divB');
    assert.equal((await get('users/p1')).divisionId, 'divB');
    assert.equal((await get('profiles/p1')).divisionId, 'divB');
  });

  it('refuses a division the caller is not in, except for an admin', async () => {
    await rejectsWithCode(activate('divC'), 'permission-denied');
    await activate('divC', 'admin');
    assert.equal((await get('users/admin')).divisionId, 'divC');
  });
});

describe('setDivisionCurrentSeason', () => {
  const setSeason = (seasonId, caller = 'leader') =>
    call('setDivisionCurrentSeason', { divisionId: DIVISION, seasonId }, authFor(caller));

  beforeEach(async () => {
    const batch = db.batch();
    batch.set(db.doc(`divisions/${DIVISION}`), { name: 'A', leaderIds: ['leader'], playerIds: ['leader', 'p1'] });
    batch.set(db.doc('users/leader'), { id: 'leader', role: 'division_leader', divisionId: DIVISION });
    batch.set(db.doc('users/p1'), { id: 'p1', role: 'player', divisionId: DIVISION });
    await batch.commit();
  });

  it('marks and clears the current season', async () => {
    await setSeason('spring-2026');
    assert.equal((await get(`divisions/${DIVISION}`)).activeSeasonId, 'spring-2026');
    await setSeason(null);
    assert.equal((await get(`divisions/${DIVISION}`)).activeSeasonId, undefined);
  });

  it('refuses a malformed season and a caller who does not lead', async () => {
    await rejectsWithCode(setSeason('summer-2026'), 'invalid-argument');
    await rejectsWithCode(setSeason('spring-2026', 'p1'), 'permission-denied');
  });
});

describe('syncProfileDivisions', () => {
  const change = (before, after) =>
    functions.syncProfileDivisions.run({
      params: { divisionId: DIVISION },
      data: { before: { data: () => before }, after: { data: () => after } },
    });

  it('adds and removes the division on rostered profiles', async () => {
    await db.doc('profiles/p1').set({ id: 'p1', divisionIds: ['divB'] });
    await db.doc('profiles/p2').set({ id: 'p2', divisionIds: [DIVISION] });
    await change({ playerIds: ['p2'], leaderIds: [] }, { playerIds: ['p1'], leaderIds: [] });
    assert.deepEqual((await get('profiles/p1')).divisionIds.sort(), ['divA', 'divB']);
    assert.deepEqual((await get('profiles/p2')).divisionIds, []);
  });

  it('skips an account with no profile instead of creating one', async () => {
    await change(undefined, { playerIds: ['ghost'], leaderIds: [] });
    assert.equal(await get('profiles/ghost'), undefined);
  });
});

describe('removeDivisionMembership and the active division', () => {
  beforeEach(async () => {
    const batch = db.batch();
    batch.set(db.doc(`divisions/${DIVISION}`), { name: 'A', leaderIds: ['leader'], playerIds: ['leader', 'p1'] });
    batch.set(db.doc('divisions/divB'), { name: 'B', leaderIds: ['p2'], playerIds: ['p2', 'p1'] });
    batch.set(db.doc('users/leader'), { id: 'leader', role: 'division_leader', divisionId: DIVISION });
    batch.set(db.doc('users/p1'), { id: 'p1', role: 'player', divisionId: DIVISION, displayName: 'p1' });
    batch.set(db.doc(`divisions/${DIVISION}/memberships/${SEASON}_L1_p1`), {
      divisionId: DIVISION,
      seasonId: SEASON,
      divisionLevelId: 'L1',
      userId: 'p1',
      role: 'player',
      status: 'active',
    });
    await batch.commit();
  });

  it("moves a removed player's active division to another division they're on", async () => {
    const result = await call(
      'removeDivisionMembership',
      { divisionId: DIVISION, seasonId: SEASON, userId: 'p1' },
      authFor('leader'),
    );
    assert.equal(result.detachedFromDivision, true);
    assert.equal((await get('users/p1')).divisionId, 'divB');
    assert.equal((await get('profiles/p1')).divisionId, 'divB');
  });
});
