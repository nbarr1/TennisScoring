// Cloud Functions tests against the Firestore and Storage emulators. Run by
// `pnpm test:functions`, which builds lib/index.js first.
//
// These drive the built bundle's handlers directly through each function's
// `run()`, with the Admin SDK pointed at the emulators, so they exercise the
// same code that deploys. They cover the gaps the pre-release review listed:
// concurrent ranking recalculation, report PDFs for names outside Latin-1, and
// "record match on behalf" when sending notifications fails. They also cover the
// roster callables leaders use to assign, move, and remove players.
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
// The bundle marks firebase-admin as external, so these resolve to the same
// module instances the functions use. That is what lets a test hold a query
// or fail a push send.
const { getFirestore, Query } = require('firebase-admin/firestore');
const { getStorage } = require('firebase-admin/storage');
const { Messaging } = require('firebase-admin/messaging');
const functions = require('../lib/index.js');

// Marks a test that reproduces a bug the pre-release review found and that is
// not fixed yet. node:test still runs a `todo` test and prints its result, but
// a failure does not fail the run. Once the fix lands the test passes: delete
// the marker then, so a regression fails CI again.
const knownBug = (finding) => ({ todo: `known bug: ${finding}` });

const DIVISION = 'divA';
const SEASON = '2026-H2';
const db = getFirestore();

const set = (setNumber, player1Games, player2Games) => ({
  setNumber,
  player1Games,
  player2Games,
  winner: player1Games > player2Games ? 'player1' : 'player2',
});

const finalScore = {
  sets: [set(0, 6, 2), set(1, 6, 3)],
  currentSet: 1,
  currentGame: { player1: '0', player2: '0' },
  isTiebreak: false,
  server: 'player1',
  serviceSide: 'deuce',
  player1SetsWon: 2,
  player2SetsWon: 0,
};

function match(player1Id, player2Id, overrides = {}) {
  return {
    divisionId: DIVISION,
    seasonId: SEASON,
    player1Id,
    player2Id,
    player1Name: player1Id,
    player2Name: player2Id,
    player2IsGuest: false,
    playerIds: [player1Id, player2Id],
    format: { setsToWin: 2, gamesPerSet: 6, tiebreakAt: 6, finalSetTiebreak: true },
    status: 'pending_report',
    liveScore: finalScore,
    stats: { player1: {}, player2: {} },
    advancedStatsEnabled: false,
    tipsEnabled: false,
    source: 'live',
    isDivisionMatch: true,
    winner: 'player1',
    createdBy: player1Id,
    createdAt: 1,
    completedAt: 2,
    reportSubmission: { submittedBy: player1Id, submittedAt: 2, status: 'pending_confirmation' },
    ...overrides,
  };
}

const confirmed = (m) => ({
  ...m,
  status: 'completed',
  reportSubmission: { ...m.reportSubmission, status: 'confirmed', confirmedBy: m.player2Id, confirmedAt: 3 },
});

const snapshotOf = (data) => ({ data: () => data });
const writeEvent = (matchId, beforeData, afterData) => ({
  params: { matchId },
  data: { before: snapshotOf(beforeData), after: snapshotOf(afterData) },
});

async function clearFirestore() {
  const res = await fetch(
    `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  assert.ok(res.ok, `could not clear the Firestore emulator: ${res.status}`);
}

async function seedPlayers(ids, extra = {}) {
  const batch = db.batch();
  batch.set(db.collection('divisions').doc(DIVISION), {
    name: 'A',
    inviteCode: 'ABCDEFGH',
    leaderIds: ['leader'],
    playerIds: ids,
  });
  for (const id of [...ids, 'leader']) {
    const role = id === 'leader' ? 'division_leader' : 'player';
    batch.set(db.collection('users').doc(id), {
      id,
      displayName: extra[id]?.displayName ?? id,
      email: `${id}@example.com`,
      role,
      divisionId: DIVISION,
      fcmTokens: extra[id]?.fcmTokens ?? [],
    });
  }
  await batch.commit();
}

async function singlesRankings() {
  const snap = await db.collection('divisions').doc(DIVISION).collection('rankings').get();
  return Object.fromEntries(snap.docs.map((d) => [d.data().userId, d.data()]));
}

/**
 * Holds the next Query.get() after it has read, until `release()` runs. The
 * first query recalculateRankings issues is the division's completed matches,
 * so this freezes a recalculation between its read and its writes, which is
 * the window two confirmations seconds apart can land in.
 */
function holdNextQueryRead() {
  const original = Query.prototype.get;
  let release;
  let signalRead;
  const gate = new Promise((resolve) => (release = resolve));
  const read = new Promise((resolve) => (signalRead = resolve));
  Query.prototype.get = async function heldGet(...args) {
    Query.prototype.get = original;
    const snapshot = await original.apply(this, args);
    signalRead();
    await gate;
    return snapshot;
  };
  return { read, release, restore: () => (Query.prototype.get = original) };
}

before(async () => {
  assert.equal(typeof functions.onMatchUpdate?.run, 'function', 'build lib/index.js first (pnpm build)');
});

beforeEach(clearFirestore);

after(async () => {
  await clearFirestore();
});

describe('ranking recalculation', () => {
  it('counts one confirmation on its own', async () => {
    await seedPlayers(['p1', 'p2']);
    const m1 = match('p1', 'p2');
    await db.collection('matches').doc('m1').set(confirmed(m1));
    await functions.onMatchUpdate.run(writeEvent('m1', m1, confirmed(m1)));

    const rankings = await singlesRankings();
    assert.equal(rankings.p1?.matchesWon, 1);
    assert.equal(rankings.p2?.matchesLost, 1);
  });

  it(
    'keeps both results when two matches are confirmed back to back',
    async () => {
      await seedPlayers(['p1', 'p2', 'p3', 'p4']);
      const m1 = match('p1', 'p2');
      const m2 = match('p3', 'p4');
      await db.collection('matches').doc('m1').set(confirmed(m1));
      await db.collection('matches').doc('m2').set(m2);

      // m1's recalculation reads the table while m2 is still awaiting
      // confirmation, then stalls before writing.
      const hold = holdNextQueryRead();
      let slow;
      try {
        slow = functions.onMatchUpdate.run(writeEvent('m1', m1, confirmed(m1)));
        await hold.read;
        // m2 is confirmed and its own recalculation runs to completion.
        await db.collection('matches').doc('m2').set(confirmed(m2));
        await functions.onMatchUpdate.run(writeEvent('m2', m2, confirmed(m2)));
      } finally {
        hold.release();
        hold.restore();
      }
      await slow;

      const rankings = await singlesRankings();
      assert.equal(rankings.p1?.matchesWon, 1, 'm1 is counted');
      assert.equal(rankings.p3?.matchesWon, 1, 'm2 is counted');
      assert.equal(rankings.p4?.matchesLost, 1, 'm2 is counted for the loser');
    },
  );
});

describe('season-scoped ranking recalculation', () => {
  const OTHER_SEASON = '2026-H1';

  async function seasonRankings(seasonId) {
    const snap = await db
      .collection('divisions')
      .doc(DIVISION)
      .collection('rankings')
      .where('seasonId', '==', seasonId)
      .get();
    return Object.fromEntries(snap.docs.map((d) => [d.data().userId, d.data()]));
  }

  async function setDivisionFields(fields) {
    await db.collection('divisions').doc(DIVISION).set(fields, { merge: true });
  }

  it('leaves other seasons alone when a confirmation is scoped to its season', async () => {
    await seedPlayers(['p1', 'p2', 'p3', 'p4']);
    await setDivisionFields({ activeSeasonId: SEASON, rankingsUnseasonedMatchCount: 0 });
    // A row no completed match supports. A whole-division pass would prune it;
    // a pass scoped to SEASON must not touch it.
    await db.collection('divisions').doc(DIVISION).collection('rankings').doc('stale-other').set({
      userId: 'p3',
      seasonId: OTHER_SEASON,
      matchesWon: 9,
    });
    await db.collection('users').doc('p3').set(
      { rankingSummary: { divisionId: DIVISION, seasonId: SEASON, rank: 1, matchesPlayed: 4 } },
      { merge: true },
    );
    const old = match('p3', 'p4', { seasonId: OTHER_SEASON });
    await db.collection('matches').doc('old').set(confirmed(old));

    const m1 = match('p1', 'p2');
    await db.collection('matches').doc('m1').set(confirmed(m1));
    await functions.onMatchUpdate.run(writeEvent('m1', m1, confirmed(m1)));

    const current = await seasonRankings(SEASON);
    assert.equal(current.p1?.matchesWon, 1);
    assert.equal(current.p2?.matchesLost, 1);
    const other = await seasonRankings(OTHER_SEASON);
    assert.equal(other.p3?.matchesWon, 9, 'the other season was not rewritten or pruned');
  });

  it('keeps the active-season summary when another season is recalculated', async () => {
    await seedPlayers(['p1', 'p2']);
    await setDivisionFields({ activeSeasonId: SEASON, rankingsUnseasonedMatchCount: 0 });
    const summary = { divisionId: DIVISION, seasonId: SEASON, rank: 1, matchesPlayed: 3 };
    await db.collection('users').doc('p1').set({ rankingSummary: summary }, { merge: true });

    const old = match('p1', 'p2', { seasonId: OTHER_SEASON });
    await db.collection('matches').doc('old').set(confirmed(old));
    await functions.onMatchUpdate.run(writeEvent('old', old, confirmed(old)));

    assert.equal((await seasonRankings(OTHER_SEASON)).p1?.matchesWon, 1);
    const user = (await db.collection('users').doc('p1').get()).data();
    assert.deepEqual(user.rankingSummary, summary, 'an other-season pass leaves the summary as it was');
  });

  it('recalculates the whole division while unseasoned matches may exist', async () => {
    await seedPlayers(['p1', 'p2', 'p3', 'p4']);
    // No rankingsUnseasonedMatchCount yet: the active season is not scoped.
    await setDivisionFields({ activeSeasonId: SEASON });
    const legacy = match('p3', 'p4');
    delete legacy.seasonId;
    await db.collection('matches').doc('legacy').set(confirmed(legacy));

    const m1 = match('p1', 'p2');
    await db.collection('matches').doc('m1').set(confirmed(m1));
    await functions.onMatchUpdate.run(writeEvent('m1', m1, confirmed(m1)));

    const current = await seasonRankings(SEASON);
    assert.equal(current.p1?.matchesWon, 1);
    assert.equal(current.p3?.matchesWon, 1, 'the unseasoned match still counts in the active season');
    const division = (await db.collection('divisions').doc(DIVISION).get()).data();
    assert.equal(division.rankingsUnseasonedMatchCount, 1);

    // With an unseasoned match on record, the next confirmation is also a
    // whole-division pass, so it cannot prune the legacy result's row.
    const m2 = match('p1', 'p2', { winner: 'player2' });
    await db.collection('matches').doc('m2').set(confirmed(m2));
    await functions.onMatchUpdate.run(writeEvent('m2', m2, confirmed(m2)));
    assert.equal((await seasonRankings(SEASON)).p3?.matchesWon, 1);
  });

  it('recalculates both seasons when a result moves between them', async () => {
    await seedPlayers(['p1', 'p2']);
    await setDivisionFields({ activeSeasonId: SEASON, rankingsUnseasonedMatchCount: 0 });
    const m1 = confirmed(match('p1', 'p2', { seasonId: OTHER_SEASON }));
    await db.collection('matches').doc('m1').set(m1);
    await functions.onMatchUpdate.run(writeEvent('m1', match('p1', 'p2', { seasonId: OTHER_SEASON }), m1));
    assert.equal((await seasonRankings(OTHER_SEASON)).p1?.matchesWon, 1);

    const moved = { ...m1, seasonId: SEASON };
    await db.collection('matches').doc('m1').set(moved);
    await functions.onMatchUpdate.run(writeEvent('m1', m1, moved));
    assert.equal((await seasonRankings(SEASON)).p1?.matchesWon, 1);
    assert.equal((await seasonRankings(OTHER_SEASON)).p1, undefined, 'the old season row is pruned');
  });
});

describe('match report PDF', () => {
  async function generateFor(matchId, names) {
    await seedPlayers(['p1', 'p2'], {
      p1: { displayName: names[0] },
      p2: { displayName: names[1] },
    });
    const m = match('p1', 'p2', { player1Name: names[0], player2Name: names[1] });
    await db.collection('matches').doc(matchId).set(confirmed(m));
    const file = getStorage().bucket().file(`reports/${matchId}.pdf`);
    await file.delete({ ignoreNotFound: true });

    // Signing the download link needs service-account credentials the
    // emulator run does not have, so the call can reject after the PDF is
    // stored. What matters here is whether the PDF was drawn and stored.
    const error = await functions.generateMatchReport
      .run(writeEvent(matchId, m, confirmed(m)))
      .then(() => undefined, (err) => err);
    const [exists] = await file.exists();
    return { exists, error };
  }

  it('stores a report for Latin-1 names', async () => {
    const { exists, error } = await generateFor('latin', ['José Núñez', 'Zoë Müller']);
    assert.ok(exists, `the PDF was not stored: ${error?.message}`);
  });

  it(
    'stores a report for names outside Latin-1',
    async () => {
      const { exists, error } = await generateFor('unicode', ['Łukasz Wójcik', '李娜']);
      assert.ok(exists, `the PDF was not stored: ${error?.message}`);
    },
  );
});

describe('record match on behalf', () => {
  const request = {
    auth: { uid: 'leader', token: { email: 'leader@example.com', email_verified: true } },
    data: { divisionId: DIVISION, player1Id: 'p1', player2Id: 'p2', sets: [{ p1: 6, p2: 3 }, { p1: 6, p2: 4 }] },
    rawRequest: {},
  };

  async function recordedMatchCount() {
    const snap = await db.collection('matches').where('createdBy', '==', 'leader').get();
    return snap.size;
  }

  it('records the match and notifies when everything works', async () => {
    await seedPlayers(['p1', 'p2']);
    const result = await functions.recordMatchOnBehalf.run(request);
    assert.equal(result.success, true);
    assert.equal(await recordedMatchCount(), 1);
    const mail = await db.collection('mail').get();
    assert.equal(mail.size, 2, 'both players are emailed');
  });

  it(
    'succeeds with one match when the push send fails',
    async () => {
      await seedPlayers(['p1', 'p2'], { p1: { fcmTokens: ['token-1'] } });
      const original = Messaging.prototype.sendEachForMulticast;
      Messaging.prototype.sendEachForMulticast = async () => {
        throw new Error('FCM unavailable');
      };
      try {
        const result = await functions.recordMatchOnBehalf.run(request);
        assert.equal(result.success, true);
      } finally {
        Messaging.prototype.sendEachForMulticast = original;
      }
      assert.equal(await recordedMatchCount(), 1);
    },
  );

  it(
    'succeeds with one match when the email link cannot be built',
    async () => {
      await seedPlayers(['p1', 'p2']);
      const saved = { NODE_ENV: process.env.NODE_ENV, APP_BASE_URL: process.env.APP_BASE_URL };
      process.env.NODE_ENV = 'production';
      delete process.env.APP_BASE_URL;
      try {
        const result = await functions.recordMatchOnBehalf.run(request);
        assert.equal(result.success, true);
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      assert.equal(await recordedMatchCount(), 1);
    },
  );
});

describe('results recorded without a division level', () => {
  const sets = [{ p1: 6, p2: 3 }, { p1: 6, p2: 4 }];

  async function seedLevels(levelByPlayer) {
    const divisionRef = db.collection('divisions').doc(DIVISION);
    const batch = db.batch();
    for (const levelId of new Set(Object.values(levelByPlayer))) {
      batch.set(divisionRef.collection('levels').doc(levelId), {
        divisionId: DIVISION,
        seasonId: SEASON,
        name: levelId,
        matchType: 'singles',
      });
    }
    for (const [userId, levelId] of Object.entries(levelByPlayer)) {
      batch.set(divisionRef.collection('memberships').doc(`${SEASON}_${userId}`), {
        divisionId: DIVISION,
        seasonId: SEASON,
        divisionLevelId: levelId,
        userId,
        status: 'active',
      });
    }
    await batch.commit();
  }

  async function recordAsP1() {
    const result = await functions.recordHistoricMatch.run({
      auth: { uid: 'p1', token: { email: 'p1@example.com', email_verified: true } },
      data: { divisionId: DIVISION, seasonId: SEASON, player1Id: 'p1', player2Id: 'p2', sets },
      rawRequest: {},
    });
    return (await db.collection('matches').doc(result.matchId).get()).data();
  }

  it('files the result under the level both players share', async () => {
    await seedPlayers(['p1', 'p2']);
    await seedLevels({ p1: 'beginner', p2: 'beginner' });
    const stored = await recordAsP1();
    assert.equal(stored.divisionLevelId, 'beginner');
    assert.equal(stored.matchType, 'singles');
  });

  it('files the result under the shared singles level when the players also share a doubles level', async () => {
    await seedPlayers(['p1', 'p2']);
    await seedLevels({ p1: 'beginner', p2: 'beginner' });
    const divisionRef = db.collection('divisions').doc(DIVISION);
    const batch = db.batch();
    batch.set(divisionRef.collection('levels').doc('int-doubles'), {
      divisionId: DIVISION,
      seasonId: SEASON,
      name: 'Intermediate Doubles',
      matchType: 'doubles',
    });
    for (const userId of ['p1', 'p2']) {
      batch.set(divisionRef.collection('memberships').doc(`${SEASON}_int-doubles_${userId}`), {
        divisionId: DIVISION,
        seasonId: SEASON,
        divisionLevelId: 'int-doubles',
        userId,
        status: 'active',
      });
    }
    await batch.commit();
    const stored = await recordAsP1();
    assert.equal(stored.divisionLevelId, 'beginner');
  });

  it('leaves the level blank when the players are in different levels', async () => {
    await seedPlayers(['p1', 'p2']);
    await seedLevels({ p1: 'beginner', p2: 'advanced' });
    const stored = await recordAsP1();
    assert.equal(stored.divisionLevelId, undefined);
  });

  it('files an existing level-less result when the rankings are rebuilt', async () => {
    await seedPlayers(['p1', 'p2']);
    await seedLevels({ p1: 'beginner', p2: 'beginner' });
    await db.collection('matches').doc('old').set(confirmed(match('p1', 'p2')));

    const response = await functions.recalculateDivisionRankings.run({
      auth: { uid: 'leader', token: { email: 'leader@example.com', email_verified: true } },
      data: { divisionId: DIVISION, normalizeMatches: true },
      rawRequest: {},
    });
    assert.equal(response.result.matchesNormalized, 1);

    const stored = (await db.collection('matches').doc('old').get()).data();
    assert.equal(stored.divisionLevelId, 'beginner');
    const rankings = await singlesRankings();
    assert.equal(rankings.p1?.divisionLevelId, 'beginner');
    assert.equal(rankings.p1?.matchesWon, 1);
  });
});

describe('division roster callables', () => {
  const leaderAuth = { uid: 'leader', token: { email: 'leader@example.com', email_verified: true } };
  const call = (fn, data, auth = leaderAuth) => functions[fn].run({ auth, data, rawRequest: {} });
  const membershipsCol = () => db.collection('divisions').doc(DIVISION).collection('memberships');
  const membershipId = (seasonId, levelId, userId) => `${seasonId}_${levelId}_${userId}`;

  async function seedRoster() {
    await seedPlayers(['p1', 'p2']);
    const batch = db.batch();
    for (const [seasonId, levelId, matchType] of [
      [SEASON, 'L1', 'singles'],
      [SEASON, 'L2', 'singles'],
      ['2027-H1', 'L3', 'singles'],
      [SEASON, 'D1', 'doubles'],
      [SEASON, 'D2', 'doubles'],
    ]) {
      batch.set(db.collection('divisions').doc(DIVISION).collection('levels').doc(levelId), {
        id: levelId,
        divisionId: DIVISION,
        seasonId,
        name: levelId,
        matchType,
      });
    }
    batch.set(db.collection('channels').doc('chat'), {
      type: 'division',
      divisionId: DIVISION,
      participantIds: ['leader', 'p1', 'p2'],
    });
    await batch.commit();
  }

  async function seedMembership(userId, levelId, status = 'active', seasonId = SEASON) {
    const id = membershipId(seasonId, levelId, userId);
    await membershipsCol().doc(id).set({
      id,
      divisionId: DIVISION,
      seasonId,
      divisionLevelId: levelId,
      userId,
      role: 'player',
      status,
      source: 'registered_user',
      assignedBy: 'leader',
    });
  }

  async function rosteredLevels(userId, seasonId = SEASON) {
    const snap = await membershipsCol()
      .where('userId', '==', userId)
      .where('seasonId', '==', seasonId)
      .where('status', 'in', ['active', 'waitlisted'])
      .get();
    return snap.docs.map((d) => d.data().divisionLevelId).sort();
  }

  const userDoc = async (uid) => (await db.collection('users').doc(uid).get()).data();
  const divisionDoc = async () => (await db.collection('divisions').doc(DIVISION).get()).data();
  const chatParticipants = async () => (await db.collection('channels').doc('chat').get()).data().participantIds;

  it('moves a player between levels without leaving two rostered memberships', async () => {
    await seedRoster();
    await seedMembership('p1', 'L1');
    await call('upsertDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, divisionLevelId: 'L2', userId: 'p1' });
    assert.deepEqual(await rosteredLevels('p1'), ['L2']);
    const old = (await membershipsCol().doc(membershipId(SEASON, 'L1', 'p1')).get()).data();
    assert.equal(old.status, 'removed', 'the earlier membership is archived, not deleted');
  });

  it('keeps a singles level when the player is added to a doubles level', async () => {
    await seedRoster();
    await seedMembership('p1', 'L1');
    await call('upsertDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, divisionLevelId: 'D1', userId: 'p1' });
    assert.deepEqual(await rosteredLevels('p1'), ['D1', 'L1']);
  });

  it('moves between doubles levels without touching the singles level', async () => {
    await seedRoster();
    await seedMembership('p1', 'L1', 'waitlisted');
    await seedMembership('p1', 'D1');
    await call('upsertDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, divisionLevelId: 'D2', userId: 'p1' });
    assert.deepEqual(await rosteredLevels('p1'), ['D2', 'L1']);
    const singles = (await membershipsCol().doc(membershipId(SEASON, 'L1', 'p1')).get()).data();
    assert.equal(singles.status, 'waitlisted', 'the singles membership keeps its own status');
  });

  it('moves between singles levels without touching the doubles level', async () => {
    await seedRoster();
    await seedMembership('p1', 'L1');
    await seedMembership('p1', 'D1');
    await call('upsertDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, divisionLevelId: 'L2', userId: 'p1' });
    assert.deepEqual(await rosteredLevels('p1'), ['D1', 'L2']);
  });

  it('retires a membership whose level no longer exists when the player is moved', async () => {
    await seedRoster();
    await seedMembership('p1', 'gone');
    await call('upsertDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, divisionLevelId: 'D1', userId: 'p1' });
    assert.deepEqual(await rosteredLevels('p1'), ['D1']);
  });

  it('archives a waitlisted membership when the player is moved', async () => {
    await seedRoster();
    await seedMembership('p1', 'L1', 'waitlisted');
    await call('upsertDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, divisionLevelId: 'L2', userId: 'p1' });
    assert.deepEqual(await rosteredLevels('p1'), ['L2']);
    const old = (await membershipsCol().doc(membershipId(SEASON, 'L1', 'p1')).get()).data();
    assert.equal(old?.status, 'removed', 'the waitlisted membership is archived, not deleted');
  });

  it('rejects a level that belongs to another season', async () => {
    await seedRoster();
    await assert.rejects(
      call('upsertDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, divisionLevelId: 'L3', userId: 'p1' }),
      { code: 'failed-precondition' },
    );
  });

  it('refuses callers who do not lead the division', async () => {
    await seedRoster();
    const p2Auth = { uid: 'p2', token: { email: 'p2@example.com', email_verified: true } };
    await assert.rejects(
      call('upsertDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, divisionLevelId: 'L1', userId: 'p1' }, p2Auth),
      { code: 'permission-denied' },
    );
    await assert.rejects(
      call('removeDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, userId: 'p1' }, p2Auth),
      { code: 'permission-denied' },
    );
    await assert.rejects(
      call('addPlayerToDivisionByEmail', { divisionId: DIVISION, email: 'p1@example.com' }, p2Auth),
      { code: 'permission-denied' },
    );
  });

  describe('a registered account that has not joined the division', () => {
    async function seedOutsider() {
      await seedRoster();
      await db.collection('users').doc('outsider').set({
        id: 'outsider',
        displayName: 'Outsider',
        email: 'outsider@example.com',
        phone: '555-0100',
        role: 'player',
        divisionId: 'divB',
        isRegistered: true,
        fcmTokens: ['outsider-token'],
      });
    }

    it('is not added by email, with the same answer as an unknown address', async () => {
      await seedOutsider();
      const outsider = call('addPlayerToDivisionByEmail', { divisionId: DIVISION, email: 'Outsider@Example.com' });
      await assert.rejects(outsider, { code: 'failed-precondition' });
      const unknown = call('addPlayerToDivisionByEmail', { divisionId: DIVISION, email: 'nobody@example.com' });
      await assert.rejects(unknown, { code: 'failed-precondition' });
      const [outsiderError, unknownError] = await Promise.all([outsider.catch((e) => e), unknown.catch((e) => e)]);
      assert.equal(outsiderError.message, unknownError.message, 'the answer does not say which address has an account');
      assert.ok(!(await divisionDoc()).playerIds.includes('outsider'));
      assert.equal((await userDoc('outsider')).divisionId, 'divB');
    });

    it('is not given a membership by id', async () => {
      await seedOutsider();
      await assert.rejects(
        call('upsertDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, divisionLevelId: 'L1', userId: 'outsider' }),
        { code: 'failed-precondition' },
      );
      assert.deepEqual(await rosteredLevels('outsider'), []);
      assert.ok(!(await divisionDoc()).playerIds.includes('outsider'));
    });

    it('gets a placeholder when added by email, which it takes over by joining with the code', async () => {
      await seedOutsider();
      const added = await call('addDivisionMemberPlaceholder', {
        divisionId: DIVISION,
        name: 'Outsider',
        email: 'outsider@example.com',
        seasonId: SEASON,
        divisionLevelId: 'L1',
      });
      assert.equal(added.createdPlaceholder, true, 'same result as an address nobody has signed up with');
      assert.notEqual(added.userId, 'outsider');
      assert.ok(!(await divisionDoc()).playerIds.includes('outsider'));
      assert.ok(!(await chatParticipants()).includes('outsider'), 'nobody adds a stranger to the chat');
      assert.equal((await userDoc('outsider')).divisionId, 'divB');

      const byMembership = await call('upsertDivisionMembership', {
        divisionId: DIVISION,
        seasonId: SEASON,
        divisionLevelId: 'L2',
        email: 'outsider@example.com',
      });
      assert.equal(byMembership.userId, added.userId, 'the same placeholder is reused, never the account');

      const outsiderAuth = { uid: 'outsider', token: { email: 'outsider@example.com', email_verified: true, name: 'Outsider' } };
      await call('joinDivisionByCode', { inviteCode: 'ABCDEFGH' }, outsiderAuth);
      assert.ok((await divisionDoc()).playerIds.includes('outsider'));
      assert.deepEqual(await rosteredLevels('outsider'), ['L2'], 'the placeholder\'s membership moves to the account');
    });

    it('can be rostered by an admin', async () => {
      await seedOutsider();
      await db.collection('users').doc('admin').set({ id: 'admin', role: 'admin', email: 'admin@example.com' });
      const adminAuth = { uid: 'admin', token: { email: 'admin@example.com', email_verified: true } };
      await call('upsertDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, divisionLevelId: 'L1', userId: 'outsider' }, adminAuth);
      assert.deepEqual(await rosteredLevels('outsider'), ['L1']);
      assert.equal((await userDoc('outsider')).divisionId, 'divB', 'an admin still never moves the active division');
    });
  });

  describe('a registered account that joined, active in another division', () => {
    async function seedMember() {
      await seedRoster();
      await db.collection('divisions').doc(DIVISION).update({ playerIds: ['p1', 'p2', 'member'] });
      await db.collection('users').doc('member').set({
        id: 'member',
        displayName: 'Member',
        email: 'member@example.com',
        phone: '555-0100',
        role: 'player',
        divisionId: 'divB',
        isRegistered: true,
      });
    }

    it('keeps its division and contact details when given a membership', async () => {
      await seedMember();
      await call('upsertDivisionMembership', {
        divisionId: DIVISION,
        seasonId: SEASON,
        divisionLevelId: 'L1',
        userId: 'member',
        email: 'changed@example.com',
        phone: '555-0199',
      });
      const user = await userDoc('member');
      assert.equal(user.divisionId, 'divB');
      assert.equal(user.email, 'member@example.com');
      assert.equal(user.phone, '555-0100');
      assert.deepEqual(await rosteredLevels('member'), ['L1']);
    });
  });

  it('adopts the division for a member account that has no active division', async () => {
    await seedRoster();
    await db.collection('divisions').doc(DIVISION).update({ playerIds: ['p1', 'p2', 'newcomer'] });
    await db.collection('users').doc('newcomer').set({
      id: 'newcomer',
      displayName: 'Newcomer',
      email: 'newcomer@example.com',
      role: 'player',
      divisionId: null,
    });
    await call('addPlayerToDivisionByEmail', { divisionId: DIVISION, email: 'newcomer@example.com' });
    assert.equal((await userDoc('newcomer')).divisionId, DIVISION);
  });

  describe('contact details', () => {
    const contactDoc = async (uid) =>
      (await db.collection('divisions').doc(DIVISION).collection('memberContacts').doc(uid).get()).data();

    it('go to the leader-only record, never onto the membership', async () => {
      await seedRoster();
      const { userId } = await call('upsertDivisionMembership', {
        divisionId: DIVISION,
        seasonId: SEASON,
        divisionLevelId: 'L1',
        name: 'Placeholder Pat',
        email: 'Pat@Example.com',
        phone: ' 555-0123 ',
      });
      const membership = (await membershipsCol().doc(membershipId(SEASON, 'L1', userId)).get()).data();
      assert.equal(membership.emailSnapshot, undefined);
      assert.equal(membership.phoneSnapshot, undefined);
      assert.deepEqual(
        { email: (await contactDoc(userId)).email, phone: (await contactDoc(userId)).phone },
        { email: 'pat@example.com', phone: '555-0123' },
      );
    });

    it('are cleared from a membership written before the change', async () => {
      await seedRoster();
      await seedMembership('p1', 'L1');
      await membershipsCol().doc(membershipId(SEASON, 'L1', 'p1')).update({ emailSnapshot: 'p1@example.com', phoneSnapshot: '555' });
      await call('upsertDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, divisionLevelId: 'L1', userId: 'p1' });
      const membership = (await membershipsCol().doc(membershipId(SEASON, 'L1', 'p1')).get()).data();
      assert.equal(membership.emailSnapshot, undefined);
      assert.equal(membership.phoneSnapshot, undefined);
      assert.equal((await contactDoc('p1')).email, 'p1@example.com');
    });

    it('are deleted when the player leaves every roster of the division', async () => {
      await seedRoster();
      await call('upsertDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, divisionLevelId: 'L1', userId: 'p1' });
      assert.ok(await contactDoc('p1'));
      await call('removeDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, userId: 'p1' });
      assert.equal(await contactDoc('p1'), undefined);
    });
  });

  describe('demo accounts', () => {
    const demoAuth = { uid: 'demo-leader', token: { email: 'demo-leader@example.com', email_verified: true } };

    it('cannot create a division, invite, or add players by email', async () => {
      await seedRoster();
      await assert.rejects(call('createDivision', { name: 'Mine' }, demoAuth), { code: 'permission-denied' });
      await assert.rejects(
        call('sendInvite', { email: 'someone@example.com', name: 'Someone', divisionId: DIVISION }, demoAuth),
        { code: 'permission-denied' },
      );
      await assert.rejects(
        call('addPlayerToDivisionByEmail', { divisionId: DIVISION, email: 'p1@example.com' }, demoAuth),
        { code: 'permission-denied' },
      );
    });

    it('cannot join a real division, and a real account cannot join the demo league', async () => {
      await seedRoster();
      await db.collection('divisions').doc('demo-league').set({
        name: 'Demo',
        inviteCode: 'DEMODEMO',
        leaderIds: ['demo-leader'],
        playerIds: ['demo-leader'],
        isDemo: true,
      });
      await assert.rejects(call('joinDivisionByCode', { inviteCode: 'ABCDEFGH' }, demoAuth), { code: 'permission-denied' });
      await assert.rejects(call('joinDivisionByCode', { inviteCode: 'DEMODEMO' }), { code: 'permission-denied' });
      assert.ok(!(await divisionDoc()).playerIds.includes('demo-leader'));
    });
  });

  describe('removeDivisionMembership', () => {
    it('archives a waitlisted membership and detaches the player', async () => {
      await seedRoster();
      await seedMembership('p1', 'L1', 'waitlisted');
      const result = await call('removeDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, userId: 'p1' });
      assert.deepEqual(result, { removed: 1, detachedFromDivision: true });
      assert.deepEqual(await rosteredLevels('p1'), []);
      const membership = (await membershipsCol().doc(membershipId(SEASON, 'L1', 'p1')).get()).data();
      assert.equal(membership.status, 'removed');
      assert.equal(membership.assignedBy, 'leader', 'the audit trail keeps who assigned the player');
      assert.equal(membership.removedBy, 'leader');
      assert.ok(!(await divisionDoc()).playerIds.includes('p1'));
      assert.equal((await userDoc('p1')).divisionId, null);
      assert.ok(!(await chatParticipants()).includes('p1'), 'the player leaves the division chat');
    });

    it('keeps the player in the division while another season still rosters them', async () => {
      await seedRoster();
      await seedMembership('p1', 'L1');
      // Waitlisted, so the check for a remaining membership must count waitlisted ones.
      await seedMembership('p1', 'L3', 'waitlisted', '2027-H1');
      const result = await call('removeDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, userId: 'p1' });
      assert.deepEqual(result, { removed: 1, detachedFromDivision: false });
      assert.ok((await divisionDoc()).playerIds.includes('p1'));
      assert.equal((await userDoc('p1')).divisionId, DIVISION);
      assert.ok((await chatParticipants()).includes('p1'), 'the player stays in the division chat');
    });

    it('removes only the named level when one is given', async () => {
      await seedRoster();
      // A singles and a doubles level, the pair a player can hold in one season.
      await seedMembership('p1', 'L1');
      await seedMembership('p1', 'D1');
      const result = await call('removeDivisionMembership', {
        divisionId: DIVISION,
        seasonId: SEASON,
        userId: 'p1',
        divisionLevelId: 'L1',
      });
      assert.deepEqual(result, { removed: 1, detachedFromDivision: false });
      assert.deepEqual(await rosteredLevels('p1'), ['D1']);
      assert.ok((await divisionDoc()).playerIds.includes('p1'), 'the player stays on the roster');
    });

    it('reports nothing removed for a player already off the roster', async () => {
      await seedRoster();
      const result = await call('removeDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, userId: 'p2' });
      assert.deepEqual(result, { removed: 0, detachedFromDivision: false });
      assert.ok((await divisionDoc()).playerIds.includes('p2'), 'a player never removed through this flow is left alone');
    });

    it('finishes a detach that an earlier call left undone', async () => {
      await seedRoster();
      await seedMembership('p1', 'L1', 'removed');
      const result = await call('removeDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, userId: 'p1' });
      assert.deepEqual(result, { removed: 0, detachedFromDivision: false });
      assert.ok(!(await divisionDoc()).playerIds.includes('p1'));
      assert.equal((await userDoc('p1')).divisionId, null);
      assert.ok(!(await chatParticipants()).includes('p1'));
    });

    it('leaves the active division alone when it names another division', async () => {
      await seedRoster();
      await seedMembership('p1', 'L1');
      await db.collection('users').doc('p1').set({ divisionId: 'divB' }, { merge: true });
      const result = await call('removeDivisionMembership', { divisionId: DIVISION, seasonId: SEASON, userId: 'p1' });
      assert.equal(result.detachedFromDivision, true);
      assert.equal((await userDoc('p1')).divisionId, 'divB');
    });
  });
});

describe('report confirmation timeout', () => {
  const HOUR = 60 * 60 * 1000;
  const WINDOW = 48 * HOUR;
  const pendingWithDeadline = (deadline) =>
    match('p1', 'p2', {
      reportSubmission: {
        submittedBy: 'p1',
        submittedAt: 2,
        status: 'pending_confirmation',
        ...(deadline !== undefined && { confirmationDeadline: deadline }),
      },
    });
  const read = async (id) => (await db.collection('matches').doc(id).get()).data();
  const unsubmittedMatch = () => {
    const { reportSubmission, ...rest } = match('p1', 'p2');
    return rest;
  };
  const runJob = () => functions.autoConfirmExpiredReports.run({ scheduleTime: new Date().toISOString() });

  it('starts a 48-hour window from the server clock when a report is submitted', async () => {
    await seedPlayers(['p1', 'p2']);
    const unsubmitted = unsubmittedMatch();
    // A backdated submittedAt must not shorten the window.
    const submitted = match('p1', 'p2', {
      reportSubmission: { submittedBy: 'p1', submittedAt: 1, status: 'pending_confirmation' },
    });
    await db.collection('matches').doc('m1').set(submitted);
    const before = Date.now();
    await functions.onMatchUpdate.run(writeEvent('m1', unsubmitted, submitted));
    const deadline = (await read('m1')).reportSubmission.confirmationDeadline;
    assert.ok(deadline >= before + WINDOW, 'the deadline is 48 hours from now');
    assert.ok(deadline <= Date.now() + WINDOW);
  });

  it('confirms a report nobody answered within 48 hours, and it counts in the standings', async () => {
    await seedPlayers(['p1', 'p2']);
    const expired = pendingWithDeadline(Date.now() - 1);
    await db.collection('matches').doc('m1').set(expired);
    await runJob();

    const confirmedMatch = await read('m1');
    assert.equal(confirmedMatch.status, 'completed');
    assert.equal(confirmedMatch.reportSubmission.status, 'confirmed');
    assert.equal(confirmedMatch.reportSubmission.autoConfirmed, true);
    assert.equal(confirmedMatch.reportSubmission.confirmedBy, undefined, 'nobody is named as confirming it');

    await functions.onMatchUpdate.run(writeEvent('m1', expired, confirmedMatch));
    const rankings = await singlesRankings();
    assert.equal(rankings.p1?.matchesWon, 1);
    assert.equal(rankings.p2?.matchesLost, 1);
  });

  it('leaves a report alone while its window is open', async () => {
    await seedPlayers(['p1', 'p2']);
    await db.collection('matches').doc('m1').set(pendingWithDeadline(Date.now() + HOUR));
    await runJob();
    const stillPending = await read('m1');
    assert.equal(stillPending.status, 'pending_report');
    assert.equal(stillPending.reportSubmission.status, 'pending_confirmation');
  });

  it('gives a report without a deadline a full window instead of confirming it', async () => {
    await seedPlayers(['p1', 'p2']);
    await db.collection('matches').doc('m1').set(pendingWithDeadline(undefined));
    const before = Date.now();
    await runJob();
    const stamped = await read('m1');
    assert.equal(stamped.status, 'pending_report');
    assert.ok(stamped.reportSubmission.confirmationDeadline >= before + WINDOW);
  });

  it('never confirms a disputed report or one awaiting submission', async () => {
    await seedPlayers(['p1', 'p2']);
    await db.collection('matches').doc('disputed').set(
      match('p1', 'p2', {
        status: 'disputed',
        reportSubmission: {
          submittedBy: 'p1',
          submittedAt: 2,
          status: 'disputed',
          confirmationDeadline: Date.now() - 1,
          disputedBy: 'p2',
          disputedAt: 3,
        },
      }),
    );
    await db.collection('matches').doc('unsubmitted').set(unsubmittedMatch());
    await runJob();
    assert.equal((await read('disputed')).status, 'disputed');
    assert.equal((await read('unsubmitted')).status, 'pending_report');
  });
});

describe('result appeals', () => {
  const auth = (uid) => ({ uid, token: { email: `${uid}@example.com`, email_verified: true } });
  const call = (fn, uid, data) => functions[fn].run({ auth: auth(uid), data, rawRequest: {} });
  const read = async () => (await db.collection('matches').doc('m1').get()).data();

  async function seedConfirmed(overrides = {}) {
    await seedPlayers(['p1', 'p2', 'p3']);
    await db.collection('users').doc('admin').set({
      id: 'admin',
      displayName: 'admin',
      email: 'admin@example.com',
      role: 'admin',
      divisionId: 'elsewhere',
    });
    await db.collection('matches').doc('m1').set({ ...confirmed(match('p1', 'p2')), ...overrides });
  }

  const pendingAppeal = (extra = {}) => ({
    appeal: { requestedBy: 'p2', requestedAt: 1, reason: 'The second set was 4-6', status: 'pending', ...extra },
  });

  describe('requesting', () => {
    it('lets a player appeal a confirmed result once', async () => {
      await seedConfirmed();
      await call('requestMatchAppeal', 'p2', { matchId: 'm1', reason: ' Wrong score ', sets: [{ p1: 6, p2: 2 }, { p1: 4, p2: 6 }, { p1: 10, p2: 8, matchTiebreak: true }] });
      const { appeal, liveScore } = await read();
      assert.equal(appeal.status, 'pending');
      assert.equal(appeal.requestedBy, 'p2');
      assert.equal(appeal.reason, 'Wrong score');
      assert.equal(appeal.proposedSets.length, 3);
      assert.deepEqual(liveScore, finalScore, 'the result is unchanged until a reviewer approves');

      await assert.rejects(call('requestMatchAppeal', 'p1', { matchId: 'm1', reason: 'Me too' }), {
        code: 'already-exists',
      });
    });

    it('refuses anyone who did not play in the match', async () => {
      await seedConfirmed();
      await assert.rejects(call('requestMatchAppeal', 'p3', { matchId: 'm1', reason: 'x' }), {
        code: 'permission-denied',
      });
    });

    it('refuses a result that is not confirmed yet', async () => {
      await seedConfirmed({ status: 'pending_report' });
      await assert.rejects(call('requestMatchAppeal', 'p2', { matchId: 'm1', reason: 'x' }), {
        code: 'failed-precondition',
      });
    });

    it('refuses an appeal without a reason or with an impossible score', async () => {
      await seedConfirmed();
      await assert.rejects(call('requestMatchAppeal', 'p2', { matchId: 'm1', reason: '  ' }), {
        code: 'invalid-argument',
      });
      await assert.rejects(call('requestMatchAppeal', 'p2', { matchId: 'm1', reason: 'x', sets: [{ p1: 6, p2: 6 }] }), {
        code: 'invalid-argument',
      });
      assert.equal((await read()).appeal, undefined);
    });
  });

  describe('deciding (the admin gate)', () => {
    it('refuses a player who is neither a leader nor an admin', async () => {
      await seedConfirmed(pendingAppeal());
      await assert.rejects(call('decideMatchAppeal', 'p3', { matchId: 'm1', decision: 'approve', sets: [{ p1: 2, p2: 6 }, { p1: 2, p2: 6 }] }), {
        code: 'permission-denied',
      });
      await assert.rejects(call('decideMatchAppeal', 'p2', { matchId: 'm1', decision: 'approve' }), {
        code: 'permission-denied',
      });
      assert.equal((await read()).appeal.status, 'pending');
    });

    it('refuses a leader who played in the match', async () => {
      await seedConfirmed({
        ...confirmed(match('leader', 'p2')),
        ...pendingAppeal(),
      });
      await assert.rejects(call('decideMatchAppeal', 'leader', { matchId: 'm1', decision: 'reject' }), {
        code: 'permission-denied',
      });
      assert.equal((await read()).appeal.status, 'pending');
    });

    it('lets the division leader approve with the proposed score', async () => {
      const proposedSets = [{ p1: 2, p2: 6 }, { p1: 3, p2: 6 }];
      await seedConfirmed({ ...pendingAppeal({ proposedSets }), reportUrl: 'https://example.com/old.pdf' });
      await call('decideMatchAppeal', 'leader', { matchId: 'm1', decision: 'approve', note: 'Checked with both players' });
      const decided = await read();
      assert.equal(decided.status, 'completed');
      assert.equal(decided.winner, 'player2');
      assert.equal(decided.liveScore.player2SetsWon, 2);
      assert.equal(decided.appeal.status, 'approved');
      assert.equal(decided.appeal.decidedBy, 'leader');
      assert.equal(decided.appeal.decisionNote, 'Checked with both players');
      assert.deepEqual(decided.appeal.appliedSets, proposedSets);
      assert.equal(decided.reportUrl, undefined, 'the old PDF is dropped so a new one is built');
    });

    it('lets an admin from outside the division approve with their own score', async () => {
      await seedConfirmed(pendingAppeal({ proposedSets: [{ p1: 2, p2: 6 }, { p1: 3, p2: 6 }] }));
      await call('decideMatchAppeal', 'admin', { matchId: 'm1', decision: 'approve', sets: [{ p1: 6, p2: 2 }, { p1: 4, p2: 6 }, { p1: 6, p2: 4 }] });
      const decided = await read();
      assert.equal(decided.winner, 'player1');
      assert.equal(decided.liveScore.sets.length, 3);
      assert.equal(decided.appeal.status, 'approved');
    });

    it('requires a score to approve when the player proposed none', async () => {
      await seedConfirmed(pendingAppeal());
      await assert.rejects(call('decideMatchAppeal', 'leader', { matchId: 'm1', decision: 'approve' }), {
        code: 'invalid-argument',
      });
      assert.equal((await read()).appeal.status, 'pending');
    });

    it('leaves the result as it was when the appeal is rejected, and closes the appeal', async () => {
      await seedConfirmed(pendingAppeal({ proposedSets: [{ p1: 2, p2: 6 }, { p1: 3, p2: 6 }] }));
      await call('decideMatchAppeal', 'leader', { matchId: 'm1', decision: 'reject' });
      const decided = await read();
      assert.equal(decided.appeal.status, 'rejected');
      assert.equal(decided.winner, 'player1');
      assert.deepEqual(decided.liveScore, finalScore);

      await assert.rejects(call('decideMatchAppeal', 'leader', { matchId: 'm1', decision: 'approve' }), {
        code: 'failed-precondition',
      });
      await assert.rejects(call('requestMatchAppeal', 'p2', { matchId: 'm1', reason: 'Again' }), {
        code: 'already-exists',
      });
    });
  });
});

describe('match reminders', () => {
  const HOUR = 60 * 60 * 1000;
  const read = async (id) => (await db.collection('matches').doc(id).get()).data();
  const runJob = () => functions.sendMatchReminders.run({ scheduleTime: new Date().toISOString() });
  const scheduled = (scheduledAt, overrides = {}) => {
    const { reportSubmission, winner, completedAt, ...rest } = match('p1', 'p2', {
      status: 'scheduled',
      scheduledAt,
      player1Name: 'Ann',
      player2Name: 'Bob',
      ...overrides,
    });
    return rest;
  };

  function captureSends() {
    const original = Messaging.prototype.sendEachForMulticast;
    const sent = [];
    Messaging.prototype.sendEachForMulticast = async (message) => {
      sent.push(message);
      return { responses: message.tokens.map(() => ({ success: true })), successCount: message.tokens.length, failureCount: 0 };
    };
    return { sent, restore: () => (Messaging.prototype.sendEachForMulticast = original) };
  }

  it('reminds both players once, a day ahead, naming the opponent', async () => {
    await seedPlayers(['p1', 'p2'], { p1: { fcmTokens: ['t1'] }, p2: { fcmTokens: ['t2'] } });
    const start = Date.now() + 3 * HOUR;
    await db.collection('matches').doc('soon').set(scheduled(start));
    await db.collection('matches').doc('later').set(scheduled(Date.now() + 30 * HOUR));
    const sends = captureSends();
    try {
      await runJob();
      await runJob();
    } finally {
      sends.restore();
    }
    assert.equal((await read('soon')).reminderSentFor, start);
    assert.equal((await read('later')).reminderSentFor, undefined, 'a match more than a day out waits');
    assert.equal(sends.sent.length, 2, 'one send per player, and the second run sends nothing');
    const byToken = Object.fromEntries(sends.sent.map((m) => [m.tokens[0], m]));
    assert.match(byToken.t1.notification.body, /against Bob starts in about 3 hours/);
    assert.match(byToken.t2.notification.body, /against Ann/);
    assert.deepEqual(byToken.t1.data, { type: 'match_reminder', matchId: 'soon' });
  });

  it('reminds again after a postponement, and never for a match that is not scheduled', async () => {
    await seedPlayers(['p1', 'p2']);
    const start = Date.now() + 2 * HOUR;
    await db.collection('matches').doc('moved').set(scheduled(start, { reminderSentFor: start - HOUR }));
    await db.collection('matches').doc('cancelled').set(scheduled(start, { status: 'cancelled' }));
    await runJob();
    assert.equal((await read('moved')).reminderSentFor, start);
    assert.equal((await read('cancelled')).reminderSentFor, undefined);
  });
});

describe('playoff brackets', () => {
  const LEVEL = 'gold';
  const auth = (uid) => ({ uid, token: { email: `${uid}@example.com`, email_verified: true } });
  const call = (fn, uid, data) => functions[fn].run({ auth: auth(uid), data, rawRequest: {} });
  const bracketDoc = (id) => db.collection('divisions').doc(DIVISION).collection('playoffBrackets').doc(id);
  const readBracket = async (id) => (await bracketDoc(id).get()).data();
  const readMatch = async (id) => (await db.collection('matches').doc(id).get()).data();

  async function seedLevel(matchType = 'singles') {
    await db.collection('divisions').doc(DIVISION).collection('levels').doc(LEVEL).set({ name: 'Gold', matchType });
  }

  /** Confirms a playoff match for one side and runs the advancement trigger. */
  async function win(matchId, side) {
    const before = await readMatch(matchId);
    const after = { ...before, status: 'completed', winner: side, liveScore: finalScore };
    await db.collection('matches').doc(matchId).set(after);
    await functions.onPlayoffMatchUpdate.run(writeEvent(matchId, before, after));
  }

  const publish = (playerIds, extra = {}) =>
    call('publishPlayoffBracket', 'leader', {
      divisionId: DIVISION,
      seasonId: SEASON,
      divisionLevelId: LEVEL,
      name: 'Fall playoffs',
      playerIds,
      ...extra,
    });

  it('seeds a bracket, keeps it out of the standings, and plays it through to a champion', async () => {
    await seedPlayers(['p1', 'p2', 'p3', 'p4']);
    await seedLevel();
    const startAt = Date.now() + 24 * 60 * 60 * 1000;
    const result = await publish(['p1', 'p2', 'p3', 'p4'], { startAt, intervalDays: 7 });
    assert.equal(result.matchesCreated, 2);
    assert.equal(result.totalRounds, 2);

    let bracket = await readBracket(result.bracketId);
    assert.equal(bracket.status, 'in_progress');
    const semi1 = bracket.slots.r1s0;
    const semi2 = bracket.slots.r1s1;
    assert.deepEqual([semi1.player1Id, semi1.player2Id], ['p1', 'p4']);
    assert.deepEqual([semi2.player1Id, semi2.player2Id], ['p2', 'p3']);

    const firstSemi = await readMatch(semi1.matchId);
    assert.equal(firstSemi.status, 'scheduled');
    assert.equal(firstSemi.source, 'playoff');
    assert.equal(firstSemi.isDivisionMatch, false, 'playoff results do not change the standings');
    assert.equal(firstSemi.scheduledAt, startAt);
    assert.deepEqual(firstSemi.playoff, { bracketId: result.bracketId, round: 1, slot: 0, totalRounds: 2 });

    await win(semi1.matchId, 'player2');
    bracket = await readBracket(result.bracketId);
    assert.equal(bracket.slots.r1s0.winnerId, 'p4');
    assert.equal(bracket.slots.r2s0.player1Id, 'p4');
    assert.equal(bracket.slots.r2s0.matchId, undefined, 'the final waits for the other semifinal');

    await win(semi2.matchId, 'player1');
    bracket = await readBracket(result.bracketId);
    const finalId = bracket.slots.r2s0.matchId;
    assert.ok(finalId, 'the final is created once both finalists are known');
    const final = await readMatch(finalId);
    assert.deepEqual(final.playerIds, ['p4', 'p2']);
    assert.equal(final.scheduledAt, startAt + 7 * 24 * 60 * 60 * 1000);

    await win(finalId, 'player2');
    bracket = await readBracket(result.bracketId);
    assert.equal(bracket.status, 'completed');
    assert.equal(bracket.championId, 'p2');
  });

  it('gives the top seeds byes', async () => {
    await seedPlayers(['p1', 'p2', 'p3']);
    await seedLevel();
    const result = await publish(['p1', 'p2', 'p3']);
    assert.equal(result.matchesCreated, 1);
    const bracket = await readBracket(result.bracketId);
    assert.equal(bracket.slots.r1s0.bye, true);
    assert.equal(bracket.slots.r2s0.player1Id, 'p1');
  });

  it('ignores a repeated trigger and a match that is not the slot\'s', async () => {
    await seedPlayers(['p1', 'p2']);
    await seedLevel();
    const result = await publish(['p1', 'p2']);
    const bracket = await readBracket(result.bracketId);
    const finalId = bracket.slots.r1s0.matchId;

    const forged = { ...(await readMatch(finalId)), status: 'completed', winner: 'player2' };
    await functions.onPlayoffMatchUpdate.run(writeEvent('other', { ...forged, status: 'scheduled' }, forged));
    assert.equal((await readBracket(result.bracketId)).status, 'in_progress');

    await win(finalId, 'player1');
    const before = await readMatch(finalId);
    await functions.onPlayoffMatchUpdate.run(
      writeEvent(finalId, { ...before, status: 'pending_report' }, { ...before, winner: 'player2' }),
    );
    assert.equal((await readBracket(result.bracketId)).championId, 'p1');
  });

  it('refuses players and callers from outside the division, and doubles levels', async () => {
    await seedPlayers(['p1', 'p2']);
    await seedLevel();
    await db.collection('users').doc('outsider').set({ id: 'outsider', role: 'player', divisionId: 'other' });
    await assert.rejects(publish(['p1', 'outsider']), { code: 'failed-precondition' });
    await assert.rejects(
      call('publishPlayoffBracket', 'p1', { divisionId: DIVISION, seasonId: SEASON, divisionLevelId: LEVEL, playerIds: ['p1', 'p2'] }),
      { code: 'permission-denied' },
    );
    await assert.rejects(publish(['p1']), { code: 'invalid-argument' });
    await seedLevel('doubles');
    await assert.rejects(publish(['p1', 'p2']), { code: 'failed-precondition' });
  });

  it('cancels the matches not yet played when a leader cancels the playoff', async () => {
    await seedPlayers(['p1', 'p2', 'p3', 'p4']);
    await seedLevel();
    const result = await publish(['p1', 'p2', 'p3', 'p4']);
    const bracket = await readBracket(result.bracketId);
    await win(bracket.slots.r1s0.matchId, 'player1');
    const cancelled = await call('cancelPlayoffBracket', 'leader', { divisionId: DIVISION, bracketId: result.bracketId });
    assert.equal(cancelled.matchesCancelled, 1);
    assert.equal((await readMatch(bracket.slots.r1s1.matchId)).status, 'cancelled');
    assert.equal((await readMatch(bracket.slots.r1s0.matchId)).status, 'completed');
    assert.equal((await readBracket(result.bracketId)).status, 'cancelled');
  });

  describe('settling a slot without a result', () => {
    const resolve = (uid, data) => call('resolvePlayoffSlot', uid, { divisionId: DIVISION, ...data });

    it('records a walkover, cancels the unplayed match, and advances the winner', async () => {
      await seedPlayers(['p1', 'p2', 'p3', 'p4']);
      await seedLevel();
      const result = await publish(['p1', 'p2', 'p3', 'p4']);
      let bracket = await readBracket(result.bracketId);
      const semi1Id = bracket.slots.r1s0.matchId;

      await resolve('leader', { bracketId: result.bracketId, round: 1, slot: 0, action: 'walkover', winnerId: 'p4' });
      bracket = await readBracket(result.bracketId);
      assert.equal(bracket.slots.r1s0.winnerId, 'p4');
      assert.equal(bracket.slots.r1s0.walkover, true);
      assert.equal(bracket.slots.r2s0.player1Id, 'p4');
      assert.equal((await readMatch(semi1Id)).status, 'cancelled');

      // The other semifinal is played; the final is then created as usual.
      await win(bracket.slots.r1s1.matchId, 'player1');
      bracket = await readBracket(result.bracketId);
      assert.ok(bracket.slots.r2s0.matchId);

      // A walkover in the final crowns the champion.
      const champion = await resolve('leader', {
        bracketId: result.bracketId,
        round: 2,
        slot: 0,
        action: 'walkover',
        winnerId: 'p2',
      });
      assert.equal(champion.championId, 'p2');
      bracket = await readBracket(result.bracketId);
      assert.equal(bracket.status, 'completed');
      assert.equal(bracket.championId, 'p2');
    });

    it('recreates a cancelled or deleted slot match, and the new match advances the bracket', async () => {
      await seedPlayers(['p1', 'p2']);
      await seedLevel();
      const result = await publish(['p1', 'p2']);
      let bracket = await readBracket(result.bracketId);
      const oldId = bracket.slots.r1s0.matchId;

      await assert.rejects(
        resolve('leader', { bracketId: result.bracketId, round: 1, slot: 0, action: 'recreate' }),
        { code: 'failed-precondition' },
        'a match that still stands is not replaced',
      );

      await db.collection('matches').doc(oldId).update({ status: 'cancelled' });
      const recreated = await resolve('leader', { bracketId: result.bracketId, round: 1, slot: 0, action: 'recreate' });
      assert.ok(recreated.matchId && recreated.matchId !== oldId);
      bracket = await readBracket(result.bracketId);
      assert.equal(bracket.slots.r1s0.matchId, recreated.matchId);
      const fresh = await readMatch(recreated.matchId);
      assert.equal(fresh.status, 'scheduled');
      assert.deepEqual(fresh.playoff, { bracketId: result.bracketId, round: 1, slot: 0, totalRounds: 1 });

      await db.collection('matches').doc(recreated.matchId).delete();
      const again = await resolve('leader', { bracketId: result.bracketId, round: 1, slot: 0, action: 'recreate' });
      await win(again.matchId, 'player2');
      assert.equal((await readBracket(result.bracketId)).championId, 'p2');
    });

    it('refuses players, strangers as winners, and slots with a reported result', async () => {
      await seedPlayers(['p1', 'p2']);
      await seedLevel();
      const result = await publish(['p1', 'p2']);
      const place = { bracketId: result.bracketId, round: 1, slot: 0 };
      await assert.rejects(resolve('p1', { ...place, action: 'walkover', winnerId: 'p1' }), { code: 'permission-denied' });
      await assert.rejects(resolve('leader', { ...place, action: 'walkover', winnerId: 'p3' }), { code: 'invalid-argument' });
      const bracket = await readBracket(result.bracketId);
      await db.collection('matches').doc(bracket.slots.r1s0.matchId).update({ status: 'pending_report' });
      await assert.rejects(resolve('leader', { ...place, action: 'walkover', winnerId: 'p1' }), {
        code: 'failed-precondition',
      });
    });
  });

  it('hands a merged placeholder\'s seat to the real account, so its wins still advance the bracket', async () => {
    await seedPlayers(['p1', 'ph', 'real']);
    await db.collection('users').doc('ph').set({ isRegistered: false, displayName: 'Placeholder' }, { merge: true });
    await db.collection('users').doc('real').set({ displayName: 'Real Player' }, { merge: true });
    await seedLevel();
    const result = await publish(['p1', 'ph']);
    const matchId = (await readBracket(result.bracketId)).slots.r1s0.matchId;

    await call('mergeDivisionPlayerRecords', 'leader', { divisionId: DIVISION, sourceUserId: 'ph', targetUserId: 'real' });
    const bracket = await readBracket(result.bracketId);
    assert.deepEqual(bracket.seedIds, ['p1', 'real']);
    assert.equal(bracket.slots.r1s0.player2Id, 'real');
    assert.equal(bracket.playerNames.real, 'Real Player');
    assert.equal(bracket.playerNames.ph, undefined);
    assert.equal((await readMatch(matchId)).player2Id, 'real');

    await win(matchId, 'player2');
    assert.equal((await readBracket(result.bracketId)).championId, 'real');
  });
});

describe('scoreMatchPoint duplicate check', () => {
  const auth = (uid) => ({ uid, token: { email: `${uid}@example.com`, email_verified: true } });
  const score = (uid, scorer, pointId) =>
    functions.scoreMatchPoint.run({ auth: auth(uid), data: { matchId: 'live', scorer, pointId }, rawRequest: {} });
  const readLive = async () => (await db.collection('matches').doc('live').get()).data();

  it('ignores a resent point after another device scored', async () => {
    await seedPlayers(['p1', 'p2']);
    const blank = {
      sets: [{ setNumber: 0, player1Games: 0, player2Games: 0 }],
      currentSet: 0,
      currentGame: { player1: '0', player2: '0' },
      isTiebreak: false,
      server: 'player1',
      serviceSide: 'deuce',
      player1SetsWon: 0,
      player2SetsWon: 0,
    };
    const seeded = match('p1', 'p2', { status: 'in_progress', liveScore: blank });
    delete seeded.winner;
    delete seeded.reportSubmission;
    delete seeded.completedAt;
    await db.collection('matches').doc('live').set(seeded);
    // Device A's point lands but its reply is lost; device B then scores.
    await score('p1', 'player1', 'a-1');
    await score('p2', 'player2', 'b-1');
    // Device A resends its point.
    await score('p1', 'player1', 'a-1');
    const live = await readLive();
    assert.deepEqual(live.liveScore.currentGame, { player1: '15', player2: '15' }, 'a-1 counted once');
    assert.deepEqual(live.recentPointIds, ['a-1', 'b-1']);
    assert.equal(live.lastPointId, 'b-1');
  });
});

describe('account deletion', () => {
  const { Auth } = require('firebase-admin/auth');
  const membershipsOf = (divisionId) => db.collection('divisions').doc(divisionId).collection('memberships');
  const contactOf = (divisionId, uid) =>
    db.collection('divisions').doc(divisionId).collection('memberContacts').doc(uid);

  it('scrubs contact copies from every division, including ones the account already left', async () => {
    await seedPlayers(['p1', 'p2']);
    await db.collection('divisions').doc('divOld').set({ name: 'Old', leaderIds: ['someone'], playerIds: [] });
    await membershipsOf(DIVISION).doc('m-active').set({
      userId: 'p1', seasonId: SEASON, divisionLevelId: 'L1', status: 'active',
      emailSnapshot: 'p1@example.com', phoneSnapshot: '555-0100',
    });
    await membershipsOf('divOld').doc('m-old').set({
      userId: 'p1', seasonId: '2025-H2', divisionLevelId: 'L0', status: 'removed',
      emailSnapshot: 'p1@example.com', phoneSnapshot: '555-0100',
    });
    await contactOf(DIVISION, 'p1').set({ userId: 'p1', email: 'p1@example.com' });
    await contactOf('divOld', 'p1').set({ userId: 'p1', email: 'p1@example.com' });

    const original = Auth.prototype.deleteUser;
    Auth.prototype.deleteUser = async () => {};
    try {
      await functions.deleteAccount.run({
        auth: { uid: 'p1', token: { email: 'p1@example.com', email_verified: true } },
        data: {},
        rawRequest: {},
      });
    } finally {
      Auth.prototype.deleteUser = original;
    }

    for (const [divisionId, id] of [[DIVISION, 'm-active'], ['divOld', 'm-old']]) {
      const membership = (await membershipsOf(divisionId).doc(id).get()).data();
      assert.equal(membership.emailSnapshot, undefined, `${divisionId} keeps no email copy`);
      assert.equal(membership.phoneSnapshot, undefined, `${divisionId} keeps no phone copy`);
      assert.equal(membership.status, 'removed');
      assert.equal((await contactOf(divisionId, 'p1').get()).exists, false, `${divisionId} contact record is deleted`);
    }
  });
});

describe('feedback', () => {
  const auth = { uid: 'p1', token: { email: 'p1@example.com', email_verified: true, name: 'Pat' } };
  const metadata = {
    source: 'web',
    path: '/feedback',
    allowContact: true,
    userId: 'p1',
    userEmail: 'p1@example.com',
    userDisplayName: 'Pat',
    divisionId: DIVISION,
    screenContext: { note: 'private' },
  };
  let originalFetch;
  let requests;

  function stubGitHub({ repoIsPrivate }) {
    requests = [];
    globalThis.fetch = async (url, init = {}) => {
      requests.push({ url: String(url), init });
      if (!init.method || init.method === 'GET') {
        return new Response(JSON.stringify({ private: repoIsPrivate }), { status: 200 });
      }
      return new Response(JSON.stringify({ number: 7, html_url: 'https://github.com/o/r/issues/7' }), { status: 201 });
    };
  }

  before(() => {
    originalFetch = globalThis.fetch;
    process.env.GITHUB_OWNER = 'o';
    process.env.GITHUB_REPO = 'r';
    process.env.GITHUB_TOKEN = 'token';
  });
  after(() => {
    globalThis.fetch = originalFetch;
  });

  it('refuses to post to a repository that is not private', async () => {
    stubGitHub({ repoIsPrivate: false });
    await assert.rejects(
      functions.submitFeedback.run({ auth, data: { title: 'Bug', body: 'It broke', metadata }, rawRequest: {} }),
      { code: 'failed-precondition' },
    );
    assert.equal(requests.filter((r) => r.init.method === 'POST').length, 0, 'no issue is opened');
  });

  it('keeps who sent it out of the issue and in the server-only record', async () => {
    stubGitHub({ repoIsPrivate: true });
    await functions.submitFeedback.run({ auth, data: { title: 'Bug', body: 'It broke', metadata }, rawRequest: {} });
    const post = requests.find((r) => r.init.method === 'POST');
    const { body } = JSON.parse(post.init.body);
    // The reference is a random id, so leave it out of the search.
    const visible = body.replace(/Feedback reference: \S+/, '');
    for (const secret of ['p1@example.com', 'Pat', DIVISION, 'private', 'userId']) {
      assert.ok(!visible.includes(secret), `the issue does not contain ${secret}`);
    }
    assert.match(body, /- path: \/feedback/);
    const reference = body.match(/Feedback reference: (\S+)/)?.[1];
    const record = (await db.collection('feedback').doc(reference).get()).data();
    assert.equal(record.uid, 'p1');
    assert.equal(record.email, 'p1@example.com');
    assert.equal(record.issueNumber, 7);
  });

  it('stores no contact details when the player did not allow contact', async () => {
    stubGitHub({ repoIsPrivate: true });
    await functions.submitFeedback.run({
      auth,
      data: { title: 'Bug', body: 'It broke', metadata: { source: 'web', allowContact: false } },
      rawRequest: {},
    });
    const { body } = JSON.parse(requests.find((r) => r.init.method === 'POST').init.body);
    const reference = body.match(/Feedback reference: (\S+)/)?.[1];
    const record = (await db.collection('feedback').doc(reference).get()).data();
    assert.equal(record.email, undefined);
    assert.equal(record.displayName, undefined);
  });

  it('refuses demo accounts', async () => {
    stubGitHub({ repoIsPrivate: true });
    await assert.rejects(
      functions.submitFeedback.run({
        auth: { uid: 'demo-player', token: { email_verified: true } },
        data: { title: 'Bug', body: 'It broke' },
        rawRequest: {},
      }),
      { code: 'permission-denied' },
    );
  });
});

describe('profile contact sharing', () => {
  const userRef = (uid) => db.collection('users').doc(uid);
  const profileRef = (uid) => db.collection('profiles').doc(uid);
  const userEvent = (uid, beforeData, afterData) => ({
    params: { userId: uid },
    data: { before: snapshotOf(beforeData), after: snapshotOf(afterData) },
  });
  const sync = async (uid, beforeData) =>
    functions.syncProfileContact.run(userEvent(uid, beforeData, (await userRef(uid).get()).data()));

  it('shares the email and phone the player allows, and withdraws them when they stop', async () => {
    await userRef('p1').set({
      id: 'p1', email: 'p1@example.com', phone: '555-0100', isRegistered: true,
      contactPreferences: { allowEmail: true, allowSMS: true, allowInApp: true },
    });
    await profileRef('p1').set({ id: 'p1', displayName: 'P1', divisionId: DIVISION, role: 'player' });

    await sync('p1', undefined);
    let profile = (await profileRef('p1').get()).data();
    assert.equal(profile.contactEmail, 'p1@example.com');
    assert.equal(profile.contactPhone, '555-0100');

    const before = (await userRef('p1').get()).data();
    await userRef('p1').update({ contactPreferences: { allowEmail: false, allowSMS: true, allowInApp: true } });
    await sync('p1', before);
    profile = (await profileRef('p1').get()).data();
    assert.equal(profile.contactEmail, undefined);
    assert.equal(profile.contactPhone, '555-0100');
  });

  it('shares nothing for a roster placeholder', async () => {
    await userRef('ph').set({
      id: 'ph', email: 'ph@example.com', phone: '555-0101', isRegistered: false,
      contactPreferences: { allowEmail: true, allowSMS: true, allowInApp: true },
    });
    await profileRef('ph').set({ id: 'ph', displayName: 'PH', divisionId: DIVISION, role: 'player' });
    await sync('ph', undefined);
    const profile = (await profileRef('ph').get()).data();
    assert.equal(profile.contactEmail, undefined);
    assert.equal(profile.contactPhone, undefined);
  });

  it('creates no profile for a user who has none', async () => {
    await userRef('np').set({
      id: 'np', email: 'np@example.com', isRegistered: true,
      contactPreferences: { allowEmail: true, allowSMS: false, allowInApp: true },
    });
    await sync('np', undefined);
    assert.equal((await profileRef('np').get()).exists, false);
  });

  it('clears shared details when the account is deleted', async () => {
    await seedPlayers(['p1']);
    await profileRef('p1').set({
      id: 'p1', displayName: 'P1', divisionId: DIVISION, role: 'player',
      contactEmail: 'p1@example.com', contactPhone: '555-0100',
    });
    const { Auth } = require('firebase-admin/auth');
    const original = Auth.prototype.deleteUser;
    Auth.prototype.deleteUser = async () => {};
    try {
      await functions.deleteAccount.run({
        auth: { uid: 'p1', token: { email: 'p1@example.com', email_verified: true } },
        data: {},
        rawRequest: {},
      });
    } finally {
      Auth.prototype.deleteUser = original;
    }
    const profile = (await profileRef('p1').get()).data();
    assert.equal(profile.contactEmail, undefined);
    assert.equal(profile.contactPhone, undefined);
  });
});

describe('audit regression guards', () => {
  it('refuses to let a demo account delete itself', async () => {
    await assert.rejects(
      functions.deleteAccount.run({
        auth: { uid: 'demo-player', token: { email: 'demo@example.com', email_verified: true, demo: true } },
        data: {},
        rawRequest: {},
      }),
      { code: 'permission-denied' },
    );
  });

  it('transitions a scheduled match to in_progress on the first scored point', async () => {
    await seedPlayers(['p1', 'p2']);
    await db.collection('matches').doc('sched').set({
      ...match('p1', 'p2', { status: 'scheduled' }),
      liveScore: {
        sets: [{ setNumber: 0, player1Games: 0, player2Games: 0 }],
        currentSet: 0,
        currentGame: { player1: '0', player2: '0' },
        isTiebreak: false,
        server: 'player1',
        serviceSide: 'deuce',
        player1SetsWon: 0,
        player2SetsWon: 0,
      },
      stats: { player1: {}, player2: {} },
    });
    await functions.scoreMatchPoint.run({
      auth: { uid: 'p1', token: { email: 'p1@example.com', email_verified: true } },
      data: { matchId: 'sched', scorer: 'player1', pointId: 'pt-1' },
      rawRequest: {},
    });
    const updated = (await db.collection('matches').doc('sched').get()).data();
    assert.equal(updated.status, 'in_progress');
    assert.equal(typeof updated.startedAt, 'number');
    assert.equal(typeof updated.currentSetStartedAt, 'number');
  });

  it('denies a non-admin leader resolving a DM report with an outsider participant', async () => {
    await seedPlayers(['p1', 'leader']);
    await db.collection('users').doc('outsider').set({
      id: 'outsider',
      displayName: 'Outsider',
      email: 'outsider@example.com',
      role: 'player',
      divisionId: 'divOther',
    });
    await db.collection('divisions').doc(DIVISION).set({
      name: 'A',
      leaderIds: ['leader'],
      playerIds: ['p1', 'leader'],
    });
    await db.collection('channels').doc('dm-mixed').set({
      type: 'direct',
      participantIds: ['p1', 'outsider'],
    });
    await db.collection('channels').doc('dm-mixed').collection('messages').doc('m1').set({
      content: 'private text',
      senderId: 'outsider',
      senderName: 'Outsider',
      createdAt: 1,
    });
    await db.collection('messageReports').doc('rep1').set({
      channelId: 'dm-mixed',
      messageId: 'm1',
      messageContent: 'private text',
      messageSenderId: 'outsider',
      messageSenderName: 'Outsider',
      reportedBy: 'p1',
      reason: 'harassment',
      status: 'pending',
      divisionId: DIVISION,
      createdAt: 1,
    });
    await assert.rejects(
      functions.resolveMessageReport.run({
        auth: { uid: 'leader', token: { email: 'leader@example.com', email_verified: true } },
        data: { reportId: 'rep1', action: 'remove' },
        rawRequest: {},
      }),
      { code: 'permission-denied' },
    );
    assert.equal((await db.collection('channels').doc('dm-mixed').collection('messages').doc('m1').get()).exists, true);
  });

  it('filters unknown feedback labels and cleans up orphan records when GitHub fails', async () => {
    const originalFetch = globalThis.fetch;
    let postedLabels = [];
    let failCreate = false;
    globalThis.fetch = async (url, init = {}) => {
      if (init.method === 'POST') {
        postedLabels = JSON.parse(init.body).labels;
        if (failCreate) {
          return new Response(JSON.stringify({ message: 'boom' }), { status: 500 });
        }
        return new Response(JSON.stringify({ number: 7, html_url: 'https://github.com/o/r/issues/7' }), { status: 201 });
      }
      return new Response(JSON.stringify({ private: true }), { status: 200 });
    };
    const prevOwner = process.env.GITHUB_OWNER;
    const prevRepo = process.env.GITHUB_REPO;
    const prevToken = process.env.GITHUB_TOKEN;
    const prevLabels = process.env.GITHUB_FEEDBACK_LABELS;
    process.env.GITHUB_OWNER = 'o';
    process.env.GITHUB_REPO = 'r';
    process.env.GITHUB_TOKEN = 'test-token';
    process.env.GITHUB_FEEDBACK_LABELS = 'feedback';
    try {
      await functions.submitFeedback.run({
        auth: { uid: 'p1', token: { email: 'p1@example.com', email_verified: true } },
        data: { title: 'Bug', body: 'Broken', labels: ['bug', 'priority:critical', 'arbitrary-spam'] },
        rawRequest: {},
      });
      assert.deepEqual(postedLabels, ['feedback', 'bug']);

      const beforeCount = (await db.collection('feedback').get()).size;
      failCreate = true;
      await assert.rejects(
        functions.submitFeedback.run({
          auth: { uid: 'p1', token: { email: 'p1@example.com', email_verified: true } },
          data: { title: 'Bug 2', body: 'Broken 2', labels: ['bug'] },
          rawRequest: {},
        }),
        { code: 'internal' },
      );
      assert.equal((await db.collection('feedback').get()).size, beforeCount);
    } finally {
      globalThis.fetch = originalFetch;
      if (prevOwner === undefined) delete process.env.GITHUB_OWNER; else process.env.GITHUB_OWNER = prevOwner;
      if (prevRepo === undefined) delete process.env.GITHUB_REPO; else process.env.GITHUB_REPO = prevRepo;
      if (prevToken === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevToken;
      if (prevLabels === undefined) delete process.env.GITHUB_FEEDBACK_LABELS; else process.env.GITHUB_FEEDBACK_LABELS = prevLabels;
    }
  });
});
