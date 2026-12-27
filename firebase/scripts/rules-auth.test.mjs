// Authenticated Firestore rules tests. Run inside the emulator by `pnpm test:rules`.
//
// rules-smoke.mjs only proves that signed-out requests are denied. These cases cover
// what a signed-in participant may and may not do to a match, which is where the
// rules have to stop one player from settling a result without the other.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  addDoc,
  collection,
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';

const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080').split(':');

const DIVISION = 'divA';

// Marks a test that reproduces a bug the pre-release review found and that is
// not fixed yet. node:test still runs a `todo` test and prints its result, but
// a failure does not fail the run. Once the fix lands the test passes: delete
// the marker then, so a regression fails CI again.
const knownBug = (finding) => ({ todo: `known bug: ${finding}` });

const set = (setNumber, player1Games, player2Games) => ({
  setNumber,
  player1Games,
  player2Games,
  ...(player1Games !== player2Games && Math.max(player1Games, player2Games) >= 6
    ? { winner: player1Games > player2Games ? 'player1' : 'player2' }
    : {}),
});

const score = (sets, setsWon = [0, 0]) => ({
  sets,
  currentSet: sets.length - 1,
  currentGame: { player1: '0', player2: '0' },
  isTiebreak: false,
  server: 'player1',
  serviceSide: 'deuce',
  player1SetsWon: setsWon[0],
  player2SetsWon: setsWon[1],
});

const blankScore = score([set(0, 0, 0)]);
const midScore = score([set(0, 3, 2)]);
const finalScore = score([set(0, 6, 0), set(1, 6, 0)], [2, 0]);
const stats = { player1: { aces: 0 }, player2: { aces: 0 } };
const laterStats = { player1: { aces: 1 }, player2: { aces: 0 } };

function baseMatch(overrides = {}) {
  return {
    divisionId: DIVISION,
    player1Id: 'p1',
    player2Id: 'p2',
    player1Name: 'Player One',
    player2Name: 'Player Two',
    player2IsGuest: false,
    playerIds: ['p1', 'p2'],
    format: { setsToWin: 2, gamesPerSet: 6, tiebreakAt: 6, finalSetTiebreak: true },
    status: 'scheduled',
    liveScore: blankScore,
    stats,
    advancedStatsEnabled: false,
    tipsEnabled: true,
    source: 'live',
    isDivisionMatch: true,
    createdBy: 'p1',
    createdAt: 1,
    ...overrides,
  };
}

let env;

async function seed(fn) {
  await env.withSecurityRulesDisabled(async (context) => fn(context.firestore()));
}

const as = (uid) =>
  env.authenticatedContext(uid, { email: `${uid}@example.com`, email_verified: true }).firestore();
const asUnverified = (uid) =>
  env.authenticatedContext(uid, { email: `${uid}@example.com`, email_verified: false }).firestore();

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-tennis-rules-auth',
    firestore: { rules, host, port: Number(port) },
  });
});

after(async () => {
  await env?.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await seed(async (db) => {
    await setDoc(doc(db, 'divisions', DIVISION), {
      name: 'A',
      inviteCode: 'ABCDEFGH',
      leaderIds: ['leader'],
      playerIds: ['p1', 'p2', 'leader'],
    });
    const users = [
      ['p1', 'player', DIVISION],
      ['p2', 'player', DIVISION],
      ['leader', 'division_leader', DIVISION],
      ['outsider', 'player', 'divB'],
      ['loner1', 'player', null],
      ['loner2', 'player', null],
    ];
    for (const [id, role, divisionId] of users) {
      await setDoc(doc(db, 'users', id), { id, displayName: id, role, divisionId });
      await setDoc(doc(db, 'profiles', id), { id, displayName: id, role, divisionId });
    }
  });
});

describe('match create', () => {
  it('allows a participant to schedule a match', async () => {
    await assertSucceeds(addDoc(collection(as('p1'), 'matches'), baseMatch()));
  });

  for (const [field, value] of [
    ['undoSnapshot', { liveScore: finalScore, status: 'completed', stats }],
    ['reportSubmission', { submittedBy: 'p2', submittedAt: 1, status: 'pending_confirmation' }],
    ['reportUrl', 'https://example.com/report.pdf'],
    ['winner', 'player1'],
    ['completedAt', 1],
    ['appeal', { requestedBy: 'p1', requestedAt: 1, reason: 'x', status: 'approved' }],
  ]) {
    it(`denies a new match that carries ${field}`, async () => {
      await assertFails(addDoc(collection(as('p1'), 'matches'), baseMatch({ [field]: value })));
    });
  }

  it('allows a guest match only against the guest placeholder id', async () => {
    const guest = { player2IsGuest: true, playerIds: ['p1'], player2Name: 'Guest' };
    await assertSucceeds(
      addDoc(collection(as('p1'), 'matches'), baseMatch({ ...guest, player2Id: 'guest' })),
    );
    await assertFails(
      addDoc(collection(as('p1'), 'matches'), baseMatch({ ...guest, player2Id: 'p2' })),
    );
  });
});

describe('undo', () => {
  const serverSnapshot = { liveScore: blankScore, status: 'in_progress', stats };

  async function seedLive(id, overrides = {}) {
    await seed((db) =>
      setDoc(
        doc(db, 'matches', id),
        baseMatch({ status: 'in_progress', liveScore: midScore, stats: laterStats, undoSnapshot: serverSnapshot, ...overrides }),
      ),
    );
  }

  it('restores the server snapshot and consumes it', async () => {
    await seedLive('m');
    await assertSucceeds(
      updateDoc(doc(as('p2'), 'matches', 'm'), {
        liveScore: blankScore,
        status: 'in_progress',
        stats,
        undoSnapshot: deleteField(),
      }),
    );
  });

  it('denies an undo that plants a new snapshot', async () => {
    await seedLive('m');
    await assertFails(
      updateDoc(doc(as('p1'), 'matches', 'm'), {
        liveScore: blankScore,
        status: 'in_progress',
        stats,
        undoSnapshot: { liveScore: finalScore, status: 'completed', stats },
      }),
    );
  });

  it('denies landing on a snapshot that reads completed', async () => {
    await seedLive('m', { undoSnapshot: { liveScore: finalScore, status: 'completed', stats } });
    await assertFails(
      updateDoc(doc(as('p1'), 'matches', 'm'), {
        liveScore: finalScore,
        status: 'completed',
        stats,
        winner: 'player1',
        undoSnapshot: deleteField(),
      }),
    );
  });

  it('denies an undo that changes the winner', async () => {
    await seedLive('m');
    await assertFails(
      updateDoc(doc(as('p1'), 'matches', 'm'), {
        liveScore: blankScore,
        status: 'in_progress',
        stats,
        winner: 'player1',
        undoSnapshot: deleteField(),
      }),
    );
  });

  it('denies an undo on a completed match', async () => {
    await seedLive('m', { status: 'completed', winner: 'player1', liveScore: finalScore });
    await assertFails(
      updateDoc(doc(as('p2'), 'matches', 'm'), {
        liveScore: blankScore,
        status: 'in_progress',
        stats,
        winner: deleteField(),
        undoSnapshot: deleteField(),
      }),
    );
  });

  it('requires a pending report to be cleared with the undo', async () => {
    const submitted = {
      status: 'pending_report',
      winner: 'player1',
      completedAt: 5,
      liveScore: finalScore,
      reportSubmission: { submittedBy: 'p1', submittedAt: 6, status: 'pending_confirmation' },
    };
    const restore = {
      liveScore: blankScore,
      status: 'in_progress',
      stats,
      winner: deleteField(),
      completedAt: deleteField(),
      undoSnapshot: deleteField(),
    };
    await seedLive('keep', submitted);
    await assertFails(updateDoc(doc(as('p1'), 'matches', 'keep'), restore));
    await seedLive('clear', submitted);
    await assertSucceeds(
      updateDoc(doc(as('p1'), 'matches', 'clear'), { ...restore, reportSubmission: deleteField() }),
    );
  });

  it('denies a non-participant', async () => {
    await seedLive('m');
    await assertFails(
      updateDoc(doc(as('outsider'), 'matches', 'm'), {
        liveScore: blankScore,
        status: 'in_progress',
        stats,
        undoSnapshot: deleteField(),
      }),
    );
  });
});

describe('report confirmation', () => {
  beforeEach(async () => {
    await seed((db) =>
      setDoc(
        doc(db, 'matches', 'm'),
        baseMatch({
          status: 'pending_report',
          winner: 'player1',
          liveScore: finalScore,
          reportSubmission: { submittedBy: 'p1', submittedAt: 6, status: 'pending_confirmation' },
        }),
      ),
    );
  });

  const confirm = (uid) => ({
    status: 'completed',
    'reportSubmission.status': 'confirmed',
    'reportSubmission.confirmedBy': uid,
    'reportSubmission.confirmedAt': 7,
  });

  it('lets the opponent confirm', async () => {
    await assertSucceeds(updateDoc(doc(as('p2'), 'matches', 'm'), confirm('p2')));
  });

  it('denies the submitter confirming their own report', async () => {
    await assertFails(updateDoc(doc(as('p1'), 'matches', 'm'), confirm('p1')));
  });
});

describe('report confirmation window', () => {
  const HOUR = 60 * 60 * 1000;
  // The emulator compares against request.time, the server clock, so a
  // deadline an hour either side of now is unambiguously open or closed.
  const seedReport = (deadlineOffset) =>
    seed((db) =>
      setDoc(
        doc(db, 'matches', 'm'),
        baseMatch({
          status: 'pending_report',
          winner: 'player1',
          liveScore: finalScore,
          completedAt: 5,
          stats: laterStats,
          undoSnapshot: { liveScore: midScore, status: 'in_progress', stats },
          reportSubmission: {
            submittedBy: 'p1',
            submittedAt: 6,
            status: 'pending_confirmation',
            ...(deadlineOffset !== undefined && { confirmationDeadline: Date.now() + deadlineOffset }),
          },
        }),
      ),
    );
  const open = () => seedReport(HOUR);
  const closed = () => seedReport(-HOUR);

  const dispute = {
    status: 'disputed',
    'reportSubmission.status': 'disputed',
    'reportSubmission.disputedBy': 'p2',
    'reportSubmission.disputedAt': 7,
  };
  const confirm = {
    status: 'completed',
    'reportSubmission.status': 'confirmed',
    'reportSubmission.confirmedBy': 'p2',
    'reportSubmission.confirmedAt': 7,
  };
  const edit = {
    liveScore: score([set(0, 0, 6), set(1, 0, 6)], [0, 2]),
    winner: 'player2',
    status: 'pending_report',
    completedAt: deleteField(),
    reportSubmission: deleteField(),
    undoSnapshot: deleteField(),
  };
  const resubmit = (uid) => ({
    reportSubmission: { submittedBy: uid, submittedAt: 8, status: 'pending_confirmation' },
  });
  const undo = {
    liveScore: midScore,
    status: 'in_progress',
    stats,
    winner: deleteField(),
    completedAt: deleteField(),
    undoSnapshot: deleteField(),
    reportSubmission: deleteField(),
  };

  it('lets the opponent dispute while the window is open', async () => {
    await open();
    await assertSucceeds(updateDoc(doc(as('p2'), 'matches', 'm'), dispute));
  });

  it('denies a dispute once the window has closed', async () => {
    await closed();
    await assertFails(updateDoc(doc(as('p2'), 'matches', 'm'), dispute));
  });

  it('still lets the opponent confirm once the window has closed', async () => {
    await closed();
    await assertSucceeds(updateDoc(doc(as('p2'), 'matches', 'm'), confirm));
  });

  it('lets a report without a deadline yet be disputed', async () => {
    await seedReport(undefined);
    await assertSucceeds(updateDoc(doc(as('p2'), 'matches', 'm'), dispute));
  });

  it('denies a confirmation or dispute that removes or moves the deadline', async () => {
    await open();
    await assertFails(
      updateDoc(doc(as('p2'), 'matches', 'm'), { ...confirm, 'reportSubmission.confirmationDeadline': deleteField() }),
    );
    await assertFails(
      updateDoc(doc(as('p2'), 'matches', 'm'), { ...dispute, 'reportSubmission.confirmationDeadline': Date.now() + 99 * HOUR }),
    );
  });

  it('denies a participant writing their own deadline', async () => {
    await seed((db) =>
      setDoc(doc(db, 'matches', 'm'), baseMatch({ status: 'pending_report', winner: 'player1', liveScore: finalScore })),
    );
    await assertFails(
      updateDoc(doc(as('p1'), 'matches', 'm'), {
        reportSubmission: {
          submittedBy: 'p1',
          submittedAt: 6,
          status: 'pending_confirmation',
          confirmationDeadline: 1,
        },
      }),
    );
  });

  it('lets a participant edit the score only while the window is open', async () => {
    await open();
    await assertSucceeds(updateDoc(doc(as('p2'), 'matches', 'm'), edit));
    await closed();
    await assertFails(updateDoc(doc(as('p2'), 'matches', 'm'), edit));
    await assertFails(updateDoc(doc(as('p1'), 'matches', 'm'), edit));
  });

  it('denies resubmitting a report once the window has closed', async () => {
    await open();
    await assertSucceeds(updateDoc(doc(as('p2'), 'matches', 'm'), resubmit('p2')));
    await closed();
    await assertFails(updateDoc(doc(as('p2'), 'matches', 'm'), resubmit('p2')));
  });

  it('denies an undo once the window has closed', async () => {
    await open();
    await assertSucceeds(updateDoc(doc(as('p1'), 'matches', 'm'), undo));
    await closed();
    await assertFails(updateDoc(doc(as('p1'), 'matches', 'm'), undo));
  });

  it('leaves a division leader able to change the result after the window', async () => {
    await closed();
    await assertSucceeds(updateDoc(doc(as('leader'), 'matches', 'm'), edit));
  });
});

describe('result appeals', () => {
  const appeal = { requestedBy: 'p2', requestedAt: 1, reason: 'Wrong score', status: 'pending' };
  const seedCompleted = (extra = {}) =>
    seed((db) =>
      setDoc(
        doc(db, 'matches', 'm'),
        baseMatch({
          status: 'completed',
          winner: 'player1',
          liveScore: finalScore,
          completedAt: 5,
          reportSubmission: { submittedBy: 'p1', submittedAt: 6, status: 'confirmed', autoConfirmed: true, confirmedAt: 7 },
          ...extra,
        }),
      ),
    );

  it('denies a participant filing an appeal directly', async () => {
    await seedCompleted();
    await assertFails(updateDoc(doc(as('p2'), 'matches', 'm'), { appeal }));
  });

  it('denies a participant approving their own appeal', async () => {
    await seedCompleted({ appeal });
    await assertFails(updateDoc(doc(as('p2'), 'matches', 'm'), { 'appeal.status': 'approved' }));
    await assertFails(
      updateDoc(doc(as('p2'), 'matches', 'm'), {
        'appeal.status': 'approved',
        liveScore: score([set(0, 0, 6), set(1, 0, 6)], [0, 2]),
        winner: 'player2',
      }),
    );
  });

  it('denies another division member deciding an appeal', async () => {
    await seed((db) =>
      setDoc(doc(db, 'users', 'p3'), { id: 'p3', displayName: 'p3', role: 'player', divisionId: DIVISION }),
    );
    await seedCompleted({ appeal });
    await assertFails(updateDoc(doc(as('p3'), 'matches', 'm'), { 'appeal.status': 'rejected' }));
  });

  it('lets the players read the appeal on their match', async () => {
    await seedCompleted({ appeal });
    await assertSucceeds(getDoc(doc(as('p1'), 'matches', 'm')));
  });
});

describe('linking a guest opponent', () => {
  const guestMatch = (status) =>
    baseMatch({
      player2Id: 'guest',
      player2Name: 'Guest',
      player2IsGuest: true,
      playerIds: ['p1'],
      status,
      winner: 'player1',
      liveScore: finalScore,
      reportUrl: 'https://example.com/guest-report.pdf',
      reportSubmission: { submittedBy: 'p1', submittedAt: 1, status: 'confirmed', confirmedBy: 'p1', confirmedAt: 1 },
    });
  const link = { player2Id: 'p2', player2Name: 'Player Two', player2IsGuest: false, playerIds: ['p1', 'p2'] };

  it('denies re-attributing a completed guest result without reopening it', async () => {
    await seed((db) => setDoc(doc(db, 'matches', 'm'), guestMatch('completed')));
    await assertFails(updateDoc(doc(as('p1'), 'matches', 'm'), link));
  });

  it('reopens a completed guest result for the linked opponent to confirm', async () => {
    await seed((db) => setDoc(doc(db, 'matches', 'm'), guestMatch('completed')));
    await assertSucceeds(
      updateDoc(doc(as('p1'), 'matches', 'm'), {
        ...link,
        status: 'pending_report',
        reportSubmission: { submittedBy: 'p1', submittedAt: 9, status: 'pending_confirmation' },
        reportUrl: deleteField(),
      }),
    );
    await assertFails(
      updateDoc(doc(as('p1'), 'matches', 'm'), {
        status: 'completed',
        'reportSubmission.status': 'confirmed',
        'reportSubmission.confirmedBy': 'p1',
        'reportSubmission.confirmedAt': 10,
      }),
    );
    await assertSucceeds(
      updateDoc(doc(as('p2'), 'matches', 'm'), {
        status: 'completed',
        'reportSubmission.status': 'confirmed',
        'reportSubmission.confirmedBy': 'p2',
        'reportSubmission.confirmedAt': 10,
      }),
    );
  });

  it('links an unfinished guest match without changing its status', async () => {
    await seed((db) => setDoc(doc(db, 'matches', 'm'), guestMatch('in_progress')));
    await assertSucceeds(updateDoc(doc(as('p1'), 'matches', 'm'), link));
  });
});

describe('other match updates', () => {
  it('lets a participant toggle tips but not an outsider', async () => {
    await seed((db) => setDoc(doc(db, 'matches', 'm'), baseMatch({ status: 'in_progress' })));
    await assertSucceeds(updateDoc(doc(as('p2'), 'matches', 'm'), { tipsEnabled: false }));
    await assertFails(updateDoc(doc(as('outsider'), 'matches', 'm'), { tipsEnabled: true }));
  });

  it('requires a score edit to clear the old report link', async () => {
    const reported = baseMatch({
      status: 'pending_report',
      winner: 'player1',
      liveScore: finalScore,
      reportUrl: 'https://example.com/report.pdf',
    });
    const edit = {
      liveScore: score([set(0, 6, 4), set(1, 6, 4)], [2, 0]),
      winner: 'player1',
      status: 'pending_report',
      completedAt: deleteField(),
    };
    await seed((db) => setDoc(doc(db, 'matches', 'keep'), reported));
    await assertFails(updateDoc(doc(as('p2'), 'matches', 'keep'), edit));
    await seed((db) => setDoc(doc(db, 'matches', 'clear'), reported));
    await assertSucceeds(
      updateDoc(doc(as('p2'), 'matches', 'clear'), { ...edit, reportUrl: deleteField() }),
    );
    await seed((db) =>
      setDoc(doc(db, 'matches', 'confirmed'), { ...reported, status: 'completed' }),
    );
    await assertFails(
      updateDoc(doc(as('p2'), 'matches', 'confirmed'), { ...edit, reportUrl: deleteField() }),
    );
  });

  it('lets players cancel an ordinary match but not a playoff match, which a leader still can', async () => {
    await seed((db) => setDoc(doc(db, 'matches', 'm'), baseMatch()));
    await assertSucceeds(updateDoc(doc(as('p2'), 'matches', 'm'), { status: 'cancelled' }));

    const playoff = baseMatch({
      source: 'playoff',
      isDivisionMatch: false,
      createdBy: 'leader',
      playoff: { bracketId: 'b', round: 1, slot: 0, totalRounds: 1 },
    });
    await seed((db) => setDoc(doc(db, 'matches', 'po'), playoff));
    await assertFails(updateDoc(doc(as('p1'), 'matches', 'po'), { status: 'cancelled' }));
    await assertFails(updateDoc(doc(as('p2'), 'matches', 'po'), { status: 'cancelled' }));
    await seed((db) => setDoc(doc(db, 'matches', 'po-live'), { ...playoff, status: 'in_progress' }));
    await assertFails(updateDoc(doc(as('p2'), 'matches', 'po-live'), { status: 'cancelled' }));
    await assertSucceeds(updateDoc(doc(as('leader'), 'matches', 'po'), { status: 'cancelled' }));
  });

  it('denies a participant writing the applied point ids', async () => {
    await seed((db) => setDoc(doc(db, 'matches', 'm'), baseMatch({ status: 'in_progress' })));
    await assertFails(updateDoc(doc(as('p1'), 'matches', 'm'), { recentPointIds: ['x'] }));
  });

  it('denies writes to the unused actions subcollection', async () => {
    await seed((db) => setDoc(doc(db, 'matches', 'm'), baseMatch()));
    await assertFails(
      addDoc(collection(as('p1'), 'matches', 'm', 'actions'), {
        type: 'point',
        createdBy: 'p1',
        createdAt: 1,
      }),
    );
  });
});

describe('accounts without a division', () => {
  it('can read a division-mate profile but not another division-less profile', async () => {
    await assertSucceeds(getDoc(doc(as('p1'), 'profiles', 'p2')));
    await assertFails(getDoc(doc(as('loner1'), 'profiles', 'loner2')));
    await assertFails(
      getDocs(query(collection(as('loner1'), 'profiles'), where('divisionId', '==', null))),
    );
  });

  it('cannot open a direct message with another division-less account', async () => {
    const dm = (a, b) => ({ type: 'direct', participantIds: [a, b], createdAt: 1 });
    await assertSucceeds(setDoc(doc(as('p1'), 'channels', 'ok'), dm('p1', 'p2')));
    await assertFails(setDoc(doc(as('loner1'), 'channels', 'no'), dm('loner1', 'loner2')));
  });
});

describe('accounts with an unverified email address', () => {
  it('can read and edit only their own users document', async () => {
    await assertSucceeds(getDoc(doc(asUnverified('p1'), 'users', 'p1')));
    await assertSucceeds(
      updateDoc(doc(asUnverified('p1'), 'users', 'p1'), { displayName: 'Pat', updatedAt: 2 }),
    );
    await assertFails(getDoc(doc(asUnverified('p1'), 'users', 'p2')));
  });

  it('cannot read division data, profiles, or matches', async () => {
    await seed((db) => setDoc(doc(db, 'matches', 'm1'), baseMatch()));
    await assertFails(getDoc(doc(asUnverified('p1'), 'divisions', DIVISION)));
    await assertFails(getDoc(doc(asUnverified('p1'), 'profiles', 'p2')));
    await assertFails(getDoc(doc(asUnverified('p1'), 'matches', 'm1')));
    await assertSucceeds(getDoc(doc(as('p1'), 'matches', 'm1')));
  });

  it('cannot open a direct message', async () => {
    await assertFails(
      setDoc(doc(asUnverified('p1'), 'channels', 'dm'), {
        type: 'direct',
        participantIds: ['p1', 'p2'],
        createdAt: 1,
      }),
    );
  });
});

describe('onboarding', () => {
  // Mirrors updateUserProfile(uid, { tutorialDone: true }), which the web and
  // mobile tutorials call on "Get Started" and "Skip".
  function finishTutorial(uid, value = true) {
    const db = as(uid);
    const batch = writeBatch(db);
    batch.update(doc(db, 'users', uid), { tutorialDone: value, updatedAt: 2 });
    batch.set(doc(db, 'profiles', uid), { id: uid, tutorialDone: value, updatedAt: 2 }, { merge: true });
    return batch.commit();
  }

  it(
    'lets a new player finish the tutorial',
    async () => {
      await assertSucceeds(finishTutorial('p1'));
    },
  );

  it('rejects a tutorialDone that is not a boolean', async () => {
    await assertFails(finishTutorial('p1', 'yes'));
  });
});

describe('an account with no users document', () => {
  // ensureOwnUserDocument() on the web profile page. Without the onUserCreated
  // blocking function, sign-up writes no users document, and this create is
  // what keeps the profile page from failing for that account.
  const recoveryUser = (uid, overrides = {}) => ({
    id: uid,
    displayName: uid,
    email: `${uid}@example.com`,
    phone: null,
    avatarUrl: null,
    contactPreferences: { allowEmail: true, allowSMS: false, allowInApp: true },
    role: 'player',
    divisionId: null,
    fcmTokens: [],
    tipsEnabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });

  it('can read its own missing document, which is not a permission error', async () => {
    const snap = await assertSucceeds(getDoc(doc(as('newcomer'), 'users', 'newcomer')));
    if (snap.exists()) throw new Error('expected no users document');
    await assertSucceeds(getDoc(doc(asUnverified('newcomer'), 'users', 'newcomer')));
  });

  it('can create it with the recovery fields, and nothing more', async () => {
    await assertSucceeds(setDoc(doc(as('newcomer'), 'users', 'newcomer'), recoveryUser('newcomer')));
    await assertFails(
      setDoc(doc(as('other'), 'users', 'other'), recoveryUser('other', { role: 'admin' })),
    );
    await assertFails(
      setDoc(doc(as('other'), 'users', 'other'), recoveryUser('other', { divisionId: DIVISION })),
    );
    await assertFails(
      setDoc(doc(as('other'), 'users', 'other'), recoveryUser('other', { email: 'someone@example.com' })),
    );
  });

  it('cannot overwrite an existing document through the create path', async () => {
    await assertFails(setDoc(doc(as('p1'), 'users', 'p1'), recoveryUser('p1')));
  });
});

describe('editing a score', () => {
  const edit = {
    liveScore: score([set(0, 0, 6), set(1, 0, 6)], [0, 2]),
    winner: 'player2',
    status: 'pending_report',
    completedAt: deleteField(),
    reportSubmission: deleteField(),
  };

  const seedMatch = (status) =>
    seed((db) =>
      setDoc(
        doc(db, 'matches', 'm'),
        baseMatch({
          status,
          winner: 'player1',
          liveScore: finalScore,
          completedAt: 5,
          reportSubmission: {
            submittedBy: 'p1',
            submittedAt: 5,
            status: status === 'completed' ? 'confirmed' : 'pending_confirmation',
          },
        }),
      ),
    );

  it('lets a participant correct a report that is still awaiting confirmation', async () => {
    await seedMatch('pending_report');
    await assertSucceeds(updateDoc(doc(as('p1'), 'matches', 'm'), edit));
  });

  it(
    "denies a participant rewriting a confirmed result",
    async () => {
      await seedMatch('completed');
      await assertFails(updateDoc(doc(as('p2'), 'matches', 'm'), edit));
    },
  );

  it('lets a division leader correct a confirmed result', async () => {
    await seedMatch('completed');
    await assertSucceeds(updateDoc(doc(as('leader'), 'matches', 'm'), edit));
  });
});

describe('leader authority', () => {
  const completed = {
    status: 'completed',
    winner: 'player1',
    liveScore: finalScore,
    completedAt: 5,
  };

  it('stops a leader from moving a match into another division', async () => {
    await seed(async (db) => {
      await setDoc(doc(db, 'divisions', 'divB'), {
        name: 'B',
        inviteCode: 'BCDEFGHJ',
        leaderIds: ['outsider'],
        playerIds: ['outsider'],
      });
      await setDoc(doc(db, 'matches', 'm'), baseMatch());
    });
    await assertFails(
      updateDoc(doc(as('leader'), 'matches', 'm'), { ...completed, divisionId: 'divB' }),
    );
  });

  it('stops a leader from re-attributing a match to another season, level, side, or player', async () => {
    await seed((db) => setDoc(doc(db, 'matches', 'm'), baseMatch({ seasonId: 's1' })));
    const leader = doc(as('leader'), 'matches', 'm');
    await assertFails(updateDoc(leader, { seasonId: 's2' }));
    await assertFails(updateDoc(leader, { divisionLevelId: 'lvl' }));
    await assertFails(updateDoc(leader, { side1: { playerIds: ['p1', 'p2'] } }));
    // The bracket trigger advances whoever wins a match carrying `playoff`.
    await assertFails(updateDoc(leader, { playoff: { bracketId: 'b', round: 1, slot: 0, totalRounds: 1 } }));
    await assertFails(
      updateDoc(leader, { ...completed, player2Id: 'leader', playerIds: ['p1', 'leader'] }),
    );
    await assertSucceeds(updateDoc(leader, completed));
  });

  it('lets division members read playoff brackets, and nobody write them', async () => {
    await seed((db) => setDoc(doc(db, 'divisions', DIVISION, 'playoffBrackets', 'b1'), { name: 'Playoffs' }));
    await assertSucceeds(getDoc(doc(as('p1'), 'divisions', DIVISION, 'playoffBrackets', 'b1')));
    await assertFails(getDoc(doc(as('outsider'), 'divisions', DIVISION, 'playoffBrackets', 'b1')));
    await assertFails(setDoc(doc(as('leader'), 'divisions', DIVISION, 'playoffBrackets', 'b2'), { name: 'x' }));
  });

  it('lets a leader rename their division but not change its leaders or roster', async () => {
    const division = doc(as('leader'), 'divisions', DIVISION);
    await assertSucceeds(updateDoc(division, { name: 'Renamed', updatedAt: 2 }));
    await assertFails(updateDoc(division, { leaderIds: ['leader', 'outsider'] }));
    await assertFails(updateDoc(division, { playerIds: ['p1', 'p2', 'leader', 'outsider'] }));
  });
});

// Membership documents are readable by every rostered player, so players' email and
// phone live in memberContacts, which only the division's leaders and admins can read.
describe('member contact details', () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, 'divisions', DIVISION, 'memberContacts', 'p2'), {
        userId: 'p2',
        divisionId: DIVISION,
        email: 'p2@example.com',
        phone: '555-0100',
      });
      await setDoc(doc(db, 'users', 'admin'), { id: 'admin', displayName: 'admin', role: 'admin', divisionId: null });
    });
  });

  it('lets the division leader and admins read them', async () => {
    await assertSucceeds(getDoc(doc(as('leader'), 'divisions', DIVISION, 'memberContacts', 'p2')));
    await assertSucceeds(getDocs(collection(as('leader'), 'divisions', DIVISION, 'memberContacts')));
    await assertSucceeds(getDocs(collection(as('admin'), 'divisions', DIVISION, 'memberContacts')));
  });

  it('keeps them from other players, in the division or not', async () => {
    await assertFails(getDoc(doc(as('p1'), 'divisions', DIVISION, 'memberContacts', 'p2')));
    await assertFails(getDocs(collection(as('p1'), 'divisions', DIVISION, 'memberContacts')));
    await assertFails(getDoc(doc(as('outsider'), 'divisions', DIVISION, 'memberContacts', 'p2')));
  });

  it('lets nobody write them from a client', async () => {
    await assertFails(
      setDoc(doc(as('leader'), 'divisions', DIVISION, 'memberContacts', 'p1'), { userId: 'p1', email: 'x@example.com' }),
    );
    await assertFails(
      setDoc(doc(as('p1'), 'divisions', DIVISION, 'memberContacts', 'p1'), { userId: 'p1', email: 'x@example.com' }),
    );
  });

  it('shows profile contact details to division players, but only the server writes them', async () => {
    await seed((db) =>
      setDoc(doc(db, 'profiles', 'p2'), {
        id: 'p2', displayName: 'p2', role: 'player', divisionId: DIVISION,
        contactEmail: 'p2@example.com', contactPhone: '555-0100',
      }),
    );
    const profile = await getDoc(doc(as('p1'), 'profiles', 'p2'));
    assert.equal(profile.data().contactEmail, 'p2@example.com');
    await assertFails(getDoc(doc(as('outsider'), 'profiles', 'p2')));
    await assertFails(updateDoc(doc(as('p2'), 'profiles', 'p2'), { contactEmail: 'someone@example.com' }));
    await assertFails(updateDoc(doc(as('p2'), 'profiles', 'p2'), { contactPhone: '555-9999' }));
  });

  it('keeps server feedback records closed to clients', async () => {
    await seed((db) => setDoc(doc(db, 'feedback', 'f1'), { uid: 'p1', email: 'p1@example.com' }));
    await assertFails(getDoc(doc(as('p1'), 'feedback', 'f1')));
    await assertFails(getDoc(doc(as('leader'), 'feedback', 'f1')));
  });
});

// Who sees which divisions. App developers see every division, active or not, with its
// roster, levels, memberships, and standings, whatever they lead or play in. Division
// leaders see the divisions they lead and the ones they play in. Players see the divisions
// they play in now or played in during an earlier season: a past season's membership keeps
// them in the division's playerIds until a leader takes them off every season's roster.
describe('division visibility by role', () => {
  beforeEach(async () => {
    await seed(async (db) => {
      // divB: led by `outsider`; nobody from divA plays in it.
      await setDoc(doc(db, 'divisions', 'divB'), {
        name: 'B',
        inviteCode: 'BCDEFGHJ',
        leaderIds: ['outsider'],
        playerIds: ['outsider'],
      });
      // divC: `leader` plays here without leading it, and `p2` played here last season.
      // Its users docs point at divA, as an account has one active division.
      await setDoc(doc(db, 'divisions', 'divC'), {
        name: 'C (inactive)',
        inviteCode: 'CDEFGHJK',
        leaderIds: ['cLeader'],
        playerIds: ['cLeader', 'leader', 'p2'],
      });
      await setDoc(doc(db, 'divisions', 'divC', 'memberships', 'spring-2025_p2'), {
        userId: 'p2',
        seasonId: 'spring-2025',
        status: 'active',
      });
      await setDoc(doc(db, 'divisions', 'divC', 'levels', 'lvl'), { seasonId: 'spring-2025' });
      await setDoc(doc(db, 'divisions', 'divC', 'rankings', 'p2'), { userId: 'p2' });
      // divD: `p1` was on it once and a leader took them off every season's roster.
      await setDoc(doc(db, 'divisions', 'divD'), {
        name: 'D',
        inviteCode: 'DEFGHJKL',
        leaderIds: ['dLeader'],
        playerIds: ['dLeader'],
      });
      await setDoc(doc(db, 'divisions', 'divD', 'memberships', 'fall-2025_p1'), {
        userId: 'p1',
        seasonId: 'fall-2025',
        status: 'removed',
      });
      for (const [id, role, divisionId] of [
        ['dev', 'app_developer', null],
        ['cLeader', 'division_leader', 'divC'],
        ['dLeader', 'division_leader', 'divD'],
      ]) {
        await setDoc(doc(db, 'users', id), { id, displayName: id, role, divisionId });
      }
    });
  });

  it('lets an app developer list every division and read any one in full', async () => {
    const dev = as('dev');
    const all = await assertSucceeds(getDocs(collection(dev, 'divisions')));
    assert.deepEqual(all.docs.map((d) => d.id).sort(), ['divA', 'divB', 'divC', 'divD']);
    await assertSucceeds(getDoc(doc(dev, 'divisions', 'divC')));
    await assertSucceeds(getDocs(collection(dev, 'divisions', 'divC', 'memberships')));
    await assertSucceeds(getDocs(collection(dev, 'divisions', 'divC', 'levels')));
    await assertSucceeds(getDocs(collection(dev, 'divisions', 'divC', 'rankings')));
    await assertSucceeds(getDocs(query(collection(dev, 'users'), where('divisionId', '==', 'divC'))));
    await assertSucceeds(getDoc(doc(dev, 'users', 'p2')));
  });

  it('lets a division leader see the divisions they lead and play in, and no others', async () => {
    const leader = as('leader');
    await assertSucceeds(getDoc(doc(leader, 'divisions', DIVISION)));
    await assertSucceeds(getDoc(doc(leader, 'divisions', 'divC')));
    await assertSucceeds(getDocs(collection(leader, 'divisions', 'divC', 'memberships')));
    await assertFails(getDoc(doc(leader, 'divisions', 'divB')));
    await assertFails(getDocs(collection(leader, 'divisions', 'divB', 'memberships')));
    await assertFails(getDocs(collection(leader, 'divisions')));
    await assertSucceeds(
      getDocs(query(collection(leader, 'divisions'), where('leaderIds', 'array-contains', 'leader'))),
    );
    await assertSucceeds(
      getDocs(query(collection(leader, 'divisions'), where('playerIds', 'array-contains', 'leader'))),
    );
    // Playing in divC does not make them its leader: its players' private docs stay closed.
    await assertFails(getDoc(doc(leader, 'users', 'cLeader')));
  });

  it("lets a player see their current division and a past season's, and no others", async () => {
    const p2 = as('p2');
    await assertSucceeds(getDoc(doc(p2, 'divisions', DIVISION)));
    await assertSucceeds(getDoc(doc(p2, 'divisions', 'divC')));
    await assertSucceeds(getDocs(collection(p2, 'divisions', 'divC', 'memberships')));
    await assertSucceeds(getDocs(collection(p2, 'divisions', 'divC', 'levels')));
    await assertSucceeds(getDocs(collection(p2, 'divisions', 'divC', 'rankings')));
    await assertFails(getDoc(doc(p2, 'divisions', 'divB')));
    await assertFails(getDocs(collection(p2, 'divisions', 'divB', 'rankings')));
    await assertFails(getDocs(collection(p2, 'divisions')));
    await assertSucceeds(
      getDocs(query(collection(p2, 'divisions'), where('playerIds', 'array-contains', 'p2'))),
    );
  });

  it('closes a division to a player a leader took off every season of it', async () => {
    const p1 = as('p1');
    await assertFails(getDoc(doc(p1, 'divisions', 'divD')));
    await assertFails(getDocs(collection(p1, 'divisions', 'divD', 'memberships')));
  });
});

describe('profiles of players active in another division', () => {
  beforeEach(async () => {
    await seed(async (db) => {
      // `roamer` plays in divA but is active in divE. The syncProfileDivisions trigger
      // keeps every profile's divisionIds equal to the divisions whose roster holds it.
      await setDoc(doc(db, 'users', 'roamer'), { id: 'roamer', displayName: 'roamer', role: 'player', divisionId: 'divE' });
      await setDoc(doc(db, 'profiles', 'roamer'), {
        id: 'roamer',
        displayName: 'roamer',
        role: 'player',
        divisionId: 'divE',
        divisionIds: [DIVISION, 'divE'],
      });
      await setDoc(doc(db, 'profiles', 'p1'), {
        id: 'p1',
        displayName: 'p1',
        role: 'player',
        divisionId: DIVISION,
        divisionIds: [DIVISION],
      });
      await setDoc(doc(db, 'profiles', 'outsider'), {
        id: 'outsider',
        displayName: 'outsider',
        role: 'player',
        divisionId: 'divB',
        divisionIds: ['divB'],
      });
    });
  });

  it('lets players who share any division read each other, whichever is active', async () => {
    await assertSucceeds(getDoc(doc(as('p1'), 'profiles', 'roamer')));
    await assertSucceeds(getDoc(doc(as('roamer'), 'profiles', 'p1')));
    await assertFails(getDoc(doc(as('outsider'), 'profiles', 'roamer')));
    await assertFails(getDoc(doc(as('roamer'), 'profiles', 'outsider')));
  });

  it("lists everyone on the caller's active division's roster", async () => {
    const found = await assertSucceeds(
      getDocs(query(collection(as('p1'), 'profiles'), where('divisionIds', 'array-contains', DIVISION))),
    );
    assert.deepEqual(found.docs.map((d) => d.id).sort(), ['p1', 'roamer']);
    await assertFails(
      getDocs(query(collection(as('p1'), 'profiles'), where('divisionIds', 'array-contains', 'divB'))),
    );
  });

  it('lets a player message someone on their active division\'s roster who is active elsewhere', async () => {
    // roamer is on divA's roster (seed it, as the division doc in beforeEach does not list them).
    await seed(async (db) => {
      await updateDoc(doc(db, 'divisions', DIVISION), { playerIds: ['p1', 'p2', 'leader', 'roamer'] });
    });
    const dm = (a, b) => ({ type: 'direct', participantIds: [a, b], createdAt: 1 });
    await assertSucceeds(setDoc(doc(as('p1'), 'channels', 'dm1'), dm('p1', 'roamer')));
    await assertFails(setDoc(doc(as('p1'), 'channels', 'dm2'), dm('p1', 'outsider')));
  });

  it('keeps divisionIds out of what a player can write', async () => {
    await assertFails(updateDoc(doc(as('outsider'), 'profiles', 'outsider'), { divisionIds: ['divB', DIVISION] }));
  });
});

describe('reporting a message in a division chat', () => {
  beforeEach(async () => {
    await seed(async (db) => {
      // `leader` plays in divC without it being their active division.
      await setDoc(doc(db, 'divisions', 'divC'), {
        name: 'C',
        inviteCode: 'CDEFGHJK',
        leaderIds: ['cLeader'],
        playerIds: ['cLeader', 'leader'],
      });
      await setDoc(doc(db, 'channels', 'chatC'), { type: 'division', divisionId: 'divC', participantIds: ['cLeader', 'leader'] });
      await setDoc(doc(db, 'channels', 'chatC', 'messages', 'm1'), {
        content: 'rude',
        senderId: 'cLeader',
        senderName: 'cLeader',
        timestamp: 1,
      });
    });
  });

  const report = (divisionId) => ({
    channelId: 'chatC',
    messageId: 'm1',
    messageContent: 'rude',
    messageSenderId: 'cLeader',
    messageSenderName: 'cLeader',
    reportedBy: 'leader',
    reason: 'harassment',
    status: 'pending',
    divisionId,
    createdAt: 1,
  });

  it("files the report under the chat's division, even when it is not the reporter's active one", async () => {
    await assertSucceeds(setDoc(doc(as('leader'), 'messageReports', 'r1'), report('divC')));
    await assertFails(setDoc(doc(as('leader'), 'messageReports', 'r2'), report(DIVISION)));
  });

  it('allows a DM report only under a division shared by both participants', async () => {
    await seed(async (db) => {
      await setDoc(doc(db, 'channels', 'dmMixed'), { type: 'direct', participantIds: ['p1', 'outsider'] });
      await setDoc(doc(db, 'channels', 'dmMixed', 'messages', 'm1'), {
        content: 'hey',
        senderId: 'outsider',
        senderName: 'Outsider',
        timestamp: 1,
      });
      await setDoc(doc(db, 'channels', 'dmShared'), { type: 'direct', participantIds: ['p1', 'p2'] });
      await setDoc(doc(db, 'channels', 'dmShared', 'messages', 'm1'), {
        content: 'hey',
        senderId: 'p2',
        senderName: 'P2',
        timestamp: 1,
      });
    });
    const dmReport = (channelId, messageSenderId, messageSenderName, divisionId) => ({
      channelId,
      messageId: 'm1',
      messageContent: 'hey',
      messageSenderId,
      messageSenderName,
      reportedBy: 'p1',
      reason: 'harassment',
      status: 'pending',
      divisionId,
      createdAt: 1,
    });
    await assertFails(setDoc(doc(as('p1'), 'messageReports', 'r-mixed'), dmReport('dmMixed', 'outsider', 'Outsider', DIVISION)));
    await assertSucceeds(setDoc(doc(as('p1'), 'messageReports', 'r-shared'), dmReport('dmShared', 'p2', 'P2', DIVISION)));
  });

  it('rejects malformed types on match postpone and edit updates', async () => {
    await seed(async (db) => {
      await setDoc(doc(db, 'matches', 'schedEdit'), baseMatch({ status: 'scheduled' }));
      await setDoc(doc(db, 'matches', 'pendingEdit'), baseMatch({ status: 'pending_report', winner: 'player1' }));
    });
    await assertFails(updateDoc(doc(as('p1'), 'matches', 'schedEdit'), { scheduledAt: 'not-a-number' }));
    await assertSucceeds(updateDoc(doc(as('p1'), 'matches', 'schedEdit'), { scheduledAt: 123456 }));

    await assertFails(
      updateDoc(doc(as('p1'), 'matches', 'pendingEdit'), {
        liveScore: 'corrupt',
        winner: 'player1',
        reportSubmission: deleteField(),
      }),
    );
    await assertFails(
      updateDoc(doc(as('p1'), 'matches', 'pendingEdit'), {
        liveScore: blankScore,
        winner: 'invalid-winner',
        reportSubmission: deleteField(),
      }),
    );
  });
});
