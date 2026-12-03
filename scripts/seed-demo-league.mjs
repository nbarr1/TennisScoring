#!/usr/bin/env node
// Seeds, resets, or removes the demo league: a sandbox division with two
// sign-in accounts (a division leader and a player) and a season of sample
// data, for testing and guided tours.
//
// Everything the script writes is keyed to one division id, DEMO_DIVISION_ID,
// and to fixed `demo-*` user ids. Standings, rosters, chat, and the admin page
// are all scoped to a division, so nothing here appears in a real division's
// standings or roster. The demo accounts are plain division leader and player
// accounts (never admin), so they can only manage the demo division.
//
// Usage (from the repository root):
//
//   pnpm demo:seed                         dry run: prints what would be written
//   pnpm demo:seed --write                 create the demo league (keeps passwords of existing accounts)
//   pnpm demo:seed --write --reset         delete the demo league's data, then seed it again
//   pnpm demo:seed --write --rotate-passwords   also give both accounts new passwords
//   pnpm demo:seed --write --remove        delete the demo league and both demo accounts
//
// Against a real project, --write also needs --confirm-project=<project id>,
// so a credential for the wrong project cannot be written to by accident.
//
// Credentials are read the same way as the backfill scripts:
// FIREBASE_ADMIN_PROJECT_ID, FIREBASE_ADMIN_CLIENT_EMAIL, and
// FIREBASE_ADMIN_PRIVATE_KEY (a dry run also accepts Application Default
// Credentials). With
// FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST set, it writes to the
// emulators instead and needs no confirmation.
//
// Passwords are generated when an account is created (or rotated) and printed
// once. They are never written to a file. Set DEMO_LEADER_PASSWORD or
// DEMO_PLAYER_PASSWORD to choose one instead.
import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { randomBytes, randomInt } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const shared = await import(resolve(root, 'packages/shared/dist/index.mjs'));
const { buildRecordedMatchScore, createInitialScore, currentSeasonForDate, DEFAULT_FORMAT, EMPTY_STATS, divisionMembershipId } =
  shared;

export const DEMO_DIVISION_ID = 'demo-league';
const DEMO_DIVISION_NAME = 'Demo League (sandbox)';
const DEMO_LEVEL_ID = 'demo-intermediate-singles';
const DEMO_CHANNEL_ID = 'demo-league-chat';
const EMAIL_DOMAIN = process.env.DEMO_EMAIL_DOMAIN?.trim() || 'example.com';

/** The two accounts people sign in with. */
const ACCOUNTS = [
  { uid: 'demo-leader', email: `demo-leader@${EMAIL_DOMAIN}`, displayName: 'Dana Leader (demo)', role: 'division_leader', passwordEnv: 'DEMO_LEADER_PASSWORD' },
  { uid: 'demo-player', email: `demo-player@${EMAIL_DOMAIN}`, displayName: 'Pat Player (demo)', role: 'player', passwordEnv: 'DEMO_PLAYER_PASSWORD' },
];

/** Roster players with no sign-in, shown as placeholders on the roster. */
const PLACEHOLDERS = [
  { uid: 'demo-alex', displayName: 'Alex Rivera (demo)' },
  { uid: 'demo-blair', displayName: 'Blair Chen (demo)' },
  { uid: 'demo-casey', displayName: 'Casey Morgan (demo)' },
  { uid: 'demo-devon', displayName: 'Devon Patel (demo)' },
];

const LEADER = ACCOUNTS[0].uid;
const PLAYER = ACCOUNTS[1].uid;
const DEMO_UIDS = new Set([...ACCOUNTS, ...PLACEHOLDERS].map((person) => person.uid));
const NAMES = Object.fromEntries([...ACCOUNTS, ...PLACEHOLDERS].map((person) => [person.uid, person.displayName]));

const DAY = 24 * 60 * 60 * 1000;
const WRITE_LIMIT = 400;

function parseArgs(argv) {
  const flag = (name) => argv.includes(`--${name}`);
  const confirm = argv.find((arg) => arg.startsWith('--confirm-project='));
  return {
    write: flag('write'),
    reset: flag('reset'),
    remove: flag('remove'),
    rotatePasswords: flag('rotate-passwords'),
    confirmProject: confirm ? confirm.slice('--confirm-project='.length) : undefined,
  };
}

function serviceAccountFromEnvVars() {
  const projectId = process.env.FIREBASE_ADMIN_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_ADMIN_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_ADMIN_PRIVATE_KEY;
  if (!projectId || !clientEmail || !privateKey) return null;
  return { projectId, clientEmail, privateKey: privateKey.replace(/\\n/g, '\n') };
}

function usingEmulators() {
  return Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);
}

function initializeFirebase() {
  if (getApps().length) return getApps()[0];
  const serviceAccount = serviceAccountFromEnvVars();
  const projectId = serviceAccount?.projectId ?? process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT;
  const storageBucket = process.env.FIREBASE_STORAGE_BUCKET ?? (projectId ? `${projectId}.appspot.com` : undefined);
  if (usingEmulators()) {
    return initializeApp({ projectId: projectId ?? 'demo-tennis', storageBucket });
  }
  return initializeApp({
    credential: serviceAccount ? cert(serviceAccount) : applicationDefault(),
    ...(projectId ? { projectId } : {}),
    ...(storageBucket ? { storageBucket } : {}),
  });
}

/** A password that is easy to read aloud and type: three groups of letters and digits. */
function generatePassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const group = () => Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join('');
  return `${group()}-${group()}-${group()}`;
}

function inviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(randomBytes(8), (byte) => alphabet[byte % alphabet.length]).join('');
}

// ---------------------------------------------------------------------------
// Sample data

function baseMatch({ id, p1, p2, createdAt }, season) {
  return {
    id,
    divisionId: DEMO_DIVISION_ID,
    seasonId: season.id,
    divisionLevelId: DEMO_LEVEL_ID,
    matchType: 'singles',
    player1Id: p1,
    player2Id: p2,
    player1Name: NAMES[p1],
    player2Name: NAMES[p2],
    player2IsGuest: false,
    playerIds: [p1, p2],
    format: DEFAULT_FORMAT,
    stats: { player1: { ...EMPTY_STATS }, player2: { ...EMPTY_STATS } },
    advancedStatsEnabled: false,
    tipsEnabled: true,
    isDivisionMatch: true,
    createdBy: p1,
    createdAt,
  };
}

/** A match that was played, from player 1's side: `sets` are [p1Games, p2Games] pairs. */
function playedMatch(spec, season, now) {
  const { score, winner } = buildRecordedMatchScore(
    spec.sets.map(([p1, p2, matchTiebreak]) => ({ p1, p2, ...(matchTiebreak ? { matchTiebreak: true } : {}) })),
  );
  const playedAt = now - spec.daysAgo * DAY;
  const submittedBy = winner === 'player1' ? spec.p1 : spec.p2;
  const opponent = submittedBy === spec.p1 ? spec.p2 : spec.p1;
  const match = {
    ...baseMatch({ ...spec, createdAt: playedAt - 2 * DAY }, season),
    status: 'completed',
    source: 'manual',
    liveScore: score,
    winner,
    scheduledAt: playedAt,
    startedAt: playedAt,
    completedAt: playedAt + 90 * 60 * 1000,
    reportSubmission: {
      submittedBy,
      submittedAt: playedAt + 2 * 60 * 60 * 1000,
      status: 'confirmed',
      confirmedBy: opponent,
      confirmedAt: playedAt + 5 * 60 * 60 * 1000,
    },
  };
  if (spec.status === 'pending_report') {
    match.status = 'pending_report';
    // The 48-hour window Cloud Functions would stamp, set here so it holds even
    // before the trigger runs. After it passes the report confirms itself.
    match.reportSubmission = {
      submittedBy,
      submittedAt: now - 2 * 60 * 60 * 1000,
      status: 'pending_confirmation',
      confirmationDeadline: now + 48 * 60 * 60 * 1000,
    };
  }
  if (spec.status === 'disputed') {
    match.status = 'disputed';
    match.reportSubmission = {
      submittedBy,
      submittedAt: playedAt + 2 * 60 * 60 * 1000,
      status: 'disputed',
      disputedBy: opponent,
      disputedAt: playedAt + 6 * 60 * 60 * 1000,
    };
  }
  if (spec.appeal) {
    match.appeal = {
      requestedBy: spec.appeal.by,
      requestedAt: now - DAY,
      reason: spec.appeal.reason,
      proposedSets: spec.appeal.sets.map(([p1, p2]) => ({ p1, p2 })),
      status: 'pending',
    };
  }
  return match;
}

function upcomingMatch(spec, season, now) {
  return {
    ...baseMatch({ ...spec, createdAt: now - DAY }, season),
    status: spec.status,
    source: 'live',
    liveScore: createInitialScore(DEFAULT_FORMAT),
    scheduledAt: startOfHourInDays(now, spec.inDays, 18),
  };
}

/** `days` from now at `hourUtc`:00 UTC, so the sample times read as evening matches. */
function startOfHourInDays(now, days, hourUtc) {
  const date = new Date(now + days * DAY);
  date.setUTCHours(hourUtc, 0, 0, 0);
  return date.getTime();
}

export function buildDemoMatches(season, now) {
  const played = [
    { id: 'demo-match-01', p1: LEADER, p2: 'demo-alex', sets: [[6, 3], [6, 4]], daysAgo: 30 },
    { id: 'demo-match-02', p1: PLAYER, p2: 'demo-blair', sets: [[6, 4], [3, 6], [10, 7, true]], daysAgo: 27 },
    { id: 'demo-match-03', p1: 'demo-alex', p2: 'demo-casey', sets: [[7, 6], [6, 2]], daysAgo: 24 },
    { id: 'demo-match-04', p1: 'demo-casey', p2: 'demo-devon', sets: [[6, 1], [6, 2]], daysAgo: 21 },
    { id: 'demo-match-05', p1: 'demo-blair', p2: 'demo-devon', sets: [[6, 4], [6, 4]], daysAgo: 18 },
    { id: 'demo-match-06', p1: LEADER, p2: 'demo-devon', sets: [[6, 2], [6, 3]], daysAgo: 15 },
    { id: 'demo-match-07', p1: PLAYER, p2: 'demo-alex', sets: [[4, 6], [6, 7]], daysAgo: 12 },
    { id: 'demo-match-08', p1: LEADER, p2: 'demo-casey', sets: [[6, 4], [4, 6], [8, 10, true]], daysAgo: 10 },
    // A confirmed result one player has appealed. The demo leader did not play
    // in it, so they can decide the appeal from the match page.
    {
      id: 'demo-match-09',
      p1: 'demo-alex',
      p2: 'demo-blair',
      sets: [[6, 4], [6, 3]],
      daysAgo: 8,
      appeal: { by: 'demo-blair', reason: 'The second set was 6-4 to me, not 6-3 to Alex. We wrote it down wrong.', sets: [[6, 4], [4, 6], [6, 3]] },
    },
    // Disputed: Casey reported a win and the demo player disagreed. It waits
    // under Results to settle for the leader.
    { id: 'demo-match-10', p1: PLAYER, p2: 'demo-casey', sets: [[3, 6], [4, 6]], daysAgo: 5, status: 'disputed' },
    // Reported by the demo player, waiting for the demo leader to confirm or dispute.
    { id: 'demo-match-11', p1: PLAYER, p2: LEADER, sets: [[6, 4], [7, 5]], daysAgo: 1, status: 'pending_report' },
  ];
  const upcoming = [
    // Scheduled for the two accounts: open it and score points live.
    { id: 'demo-match-12', p1: LEADER, p2: PLAYER, status: 'scheduled', inDays: 3 },
    // Proposed by the demo player: the demo leader can accept or decline it.
    { id: 'demo-match-13', p1: PLAYER, p2: LEADER, status: 'proposed', inDays: 6 },
    { id: 'demo-match-14', p1: 'demo-casey', p2: 'demo-blair', status: 'scheduled', inDays: 4 },
  ];
  return [...played.map((spec) => playedMatch(spec, season, now)), ...upcoming.map((spec) => upcomingMatch(spec, season, now))];
}

function buildDemoMessages(now) {
  const messages = [
    { id: 'demo-message-01', senderId: LEADER, content: 'Welcome to the demo league. Post here to find a hitting partner or swap a match time.', minutesAgo: 3 * 24 * 60 },
    { id: 'demo-message-02', senderId: PLAYER, content: 'Anyone free for a practice set on Saturday morning?', minutesAgo: 2 * 24 * 60 },
    { id: 'demo-message-03', senderId: LEADER, content: 'Reminder: report your scores within a day of playing.', minutesAgo: 26 * 60 },
    { id: 'demo-message-04', senderId: PLAYER, content: 'Selling my old racquet, message me for a discount code!!!', minutesAgo: 20 * 60 },
  ];
  return messages.map(({ minutesAgo, ...message }) => ({
    ...message,
    channelId: DEMO_CHANNEL_ID,
    senderName: NAMES[message.senderId],
    type: 'text',
    readBy: [message.senderId],
    createdAt: now - minutesAgo * 60 * 1000,
  }));
}

// ---------------------------------------------------------------------------
// Writes

async function ensureAccounts(auth, { rotatePasswords, write }) {
  const issued = [];
  for (const account of ACCOUNTS) {
    let existing = null;
    try {
      existing = await auth.getUser(account.uid);
    } catch (error) {
      if (error?.code !== 'auth/user-not-found') throw error;
    }
    try {
      const byEmail = await auth.getUserByEmail(account.email);
      if (byEmail.uid !== account.uid) {
        throw new Error(`${account.email} already belongs to account ${byEmail.uid}, which is not a demo account. Set DEMO_EMAIL_DOMAIN to use other addresses.`);
      }
    } catch (error) {
      if (error?.code !== 'auth/user-not-found') throw error;
    }

    const needsPassword = !existing || rotatePasswords;
    const password = needsPassword ? process.env[account.passwordEnv]?.trim() || generatePassword() : undefined;
    console.log(`  account ${account.email}: ${existing ? (needsPassword ? 'update, new password' : 'update, keep password') : 'create'}`);
    if (!write) continue;

    const fields = { email: account.email, emailVerified: true, displayName: account.displayName, disabled: false, ...(password ? { password } : {}) };
    if (existing) await auth.updateUser(account.uid, fields);
    else await auth.createUser({ uid: account.uid, ...fields });
    // The functions also recognize the `demo-` uid prefix; the claim marks the account in
    // its token too, so the restrictions don't depend on the uid alone.
    await auth.setCustomUserClaims(account.uid, { demo: true });
    // A new password must end the sessions the old one opened: whoever held it during a
    // tour keeps no access afterward.
    if (existing && password) await auth.revokeRefreshTokens(account.uid);
    if (password) issued.push({ email: account.email, password, role: account.role });
  }
  return issued;
}

function seedOperations(db, season, now) {
  const ops = [];
  const set = (ref, data) => ops.push({ ref, data });
  const people = [
    ...ACCOUNTS.map((account) => ({ ...account, registered: true })),
    ...PLACEHOLDERS.map((placeholder) => ({ ...placeholder, role: 'player', registered: false })),
  ];

  set(db.collection('divisions').doc(DEMO_DIVISION_ID), {
    name: DEMO_DIVISION_NAME,
    inviteCode: inviteCode(),
    leaderIds: [LEADER],
    playerIds: people.map((person) => person.uid),
    activeSeasonId: season.id,
    isDemo: true,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });

  set(db.collection('divisions').doc(DEMO_DIVISION_ID).collection('levels').doc(DEMO_LEVEL_ID), {
    id: DEMO_LEVEL_ID,
    divisionId: DEMO_DIVISION_ID,
    seasonId: season.id,
    year: season.year,
    seasonHalf: season.half,
    name: 'Intermediate Singles',
    skillLevel: 'intermediate',
    matchType: 'singles',
    description: 'Sample level for the demo league. Safe to change.',
    rankingsEnabled: true,
    active: true,
    sortOrder: 10,
    createdAt: now,
    updatedAt: now,
  });

  for (const person of people) {
    set(db.collection('users').doc(person.uid), {
      id: person.uid,
      displayName: person.displayName,
      email: person.email ?? '',
      phone: null,
      avatarUrl: null,
      contactPreferences: { allowEmail: false, allowSMS: false, allowInApp: true },
      divisionId: DEMO_DIVISION_ID,
      role: person.role,
      fcmTokens: [],
      tipsEnabled: true,
      tutorialDone: person.registered,
      isRegistered: person.registered,
      inviteStatus: person.registered ? 'registered' : 'none',
      blockedUserIds: [],
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    set(db.collection('profiles').doc(person.uid), {
      id: person.uid,
      displayName: person.displayName,
      avatarUrl: null,
      divisionId: DEMO_DIVISION_ID,
      role: person.role,
      tutorialDone: person.registered,
      updatedAt: FieldValue.serverTimestamp(),
    });
    const membershipId = divisionMembershipId(season.id, DEMO_LEVEL_ID, person.uid);
    set(db.collection('divisions').doc(DEMO_DIVISION_ID).collection('memberships').doc(membershipId), {
      id: membershipId,
      divisionId: DEMO_DIVISION_ID,
      seasonId: season.id,
      divisionLevelId: DEMO_LEVEL_ID,
      userId: person.uid,
      displayNameSnapshot: person.displayName,
      role: person.role === 'division_leader' ? 'division_leader' : 'player',
      status: 'active',
      source: person.registered ? 'registered_user' : 'placeholder',
      assignedBy: LEADER,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }

  const messages = buildDemoMessages(now);
  const last = messages[messages.length - 1];
  set(db.collection('channels').doc(DEMO_CHANNEL_ID), {
    type: 'division',
    name: `${DEMO_DIVISION_NAME} Chat`,
    divisionId: DEMO_DIVISION_ID,
    participantIds: ACCOUNTS.map((account) => account.uid),
    lastMessage: { content: last.content, senderId: last.senderId, senderName: last.senderName, timestamp: last.createdAt },
    createdAt: now - 30 * DAY,
  });
  for (const message of messages) {
    set(db.collection('channels').doc(DEMO_CHANNEL_ID).collection('messages').doc(message.id), message);
  }
  // A report already waiting in the leader's queue (Admin, Tools, Reported messages).
  set(db.collection('messageReports').doc('demo-report-01'), {
    channelId: DEMO_CHANNEL_ID,
    messageId: last.id,
    messageContent: last.content,
    messageSenderId: last.senderId,
    messageSenderName: last.senderName,
    reportedBy: LEADER,
    reason: 'spam',
    note: 'Sample report for the demo league.',
    status: 'pending',
    divisionId: DEMO_DIVISION_ID,
    createdAt: now - 12 * 60 * 60 * 1000,
  });

  // Matches go last: completed ones start a ranking recalculation as they land,
  // which reads the roster written above.
  for (const match of buildDemoMatches(season, now)) {
    const { id, ...data } = match;
    set(db.collection('matches').doc(id), data);
  }
  return ops;
}

async function commitInBatches(db, ops) {
  for (let i = 0; i < ops.length; i += WRITE_LIMIT) {
    const batch = db.batch();
    for (const op of ops.slice(i, i + WRITE_LIMIT)) batch.set(op.ref, op.data);
    await batch.commit();
  }
}

/**
 * Every document that belongs to the demo league. Each query is filtered by
 * the demo division id or a fixed demo id, and user documents are only ever
 * deleted when they are demo ids or unregistered placeholders created inside
 * the demo division.
 */
async function collectDemoDocuments(db, { includeAccounts }) {
  const refs = new Map();
  const add = (ref) => refs.set(ref.path, ref);
  const byDivision = (collection) => db.collection(collection).where('divisionId', '==', DEMO_DIVISION_ID).get();

  const [matches, headToHead, channels, reports, invites, divisionUsers] = await Promise.all([
    byDivision('matches'),
    byDivision('headToHead'),
    byDivision('channels'),
    byDivision('messageReports'),
    byDivision('invites'),
    byDivision('users'),
  ]);
  const matchIds = matches.docs.map((doc) => doc.id);
  for (const snap of [matches, headToHead, channels, reports, invites]) snap.docs.forEach((doc) => add(doc.ref));

  // Direct conversations started during a tour: only those whose every
  // participant is a demo account.
  for (const uid of ACCOUNTS.map((account) => account.uid)) {
    const direct = await db.collection('channels').where('participantIds', 'array-contains', uid).get();
    for (const doc of direct.docs) {
      const participants = doc.data().participantIds ?? [];
      if (participants.every((id) => DEMO_UIDS.has(id))) add(doc.ref);
    }
  }

  const keptUsers = [];
  for (const doc of divisionUsers.docs) {
    const data = doc.data();
    const isDemoAccount = ACCOUNTS.some((account) => account.uid === doc.id);
    if (isDemoAccount && !includeAccounts) continue;
    if (DEMO_UIDS.has(doc.id) || data.isRegistered === false) {
      add(doc.ref);
      add(db.collection('profiles').doc(doc.id));
    } else {
      keptUsers.push(`${doc.id} (${data.displayName ?? 'no name'})`);
    }
  }
  if (includeAccounts) {
    for (const uid of DEMO_UIDS) {
      add(db.collection('users').doc(uid));
      add(db.collection('profiles').doc(uid));
    }
  }

  add(db.collection('divisions').doc(DEMO_DIVISION_ID));
  return { refs: [...refs.values()], matchIds, keptUsers };
}

async function deleteDemoData(db, { includeAccounts, write }) {
  const { refs, matchIds, keptUsers } = await collectDemoDocuments(db, { includeAccounts });
  console.log(`  delete ${refs.length} document tree(s), including ${matchIds.length} match(es)`);
  if (keptUsers.length > 0) {
    console.warn(
      `  left alone: ${keptUsers.length} registered account(s) outside the demo set whose active division is the demo league: ${keptUsers.join(', ')}. ` +
        'They joined it with its invite code; they need to switch divisions in the app.',
    );
  }
  if (!write) return;

  // Matches first and on their own: deleting a completed match recalculates
  // rankings, so the division's ranking rows are removed after that settles.
  for (const ref of refs.filter((ref) => ref.parent.id === 'matches')) await db.recursiveDelete(ref);
  for (const ref of refs.filter((ref) => ref.parent.id !== 'matches')) await db.recursiveDelete(ref);

  try {
    const bucket = getStorage().bucket();
    await Promise.all(matchIds.map((id) => bucket.file(`reports/${id}.pdf`).delete({ ignoreNotFound: true })));
  } catch (error) {
    console.warn(`  could not delete match report PDFs: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envProjectId = serviceAccountFromEnvVars()?.projectId;
  if (args.write && !usingEmulators() && (!envProjectId || args.confirmProject !== envProjectId)) {
    throw new Error(
      envProjectId
        ? `Writing to project ${envProjectId} needs --confirm-project=${envProjectId}. Nothing was changed.`
        : 'Writing to a real project needs FIREBASE_ADMIN_PROJECT_ID, FIREBASE_ADMIN_CLIENT_EMAIL, and FIREBASE_ADMIN_PRIVATE_KEY, plus --confirm-project=<project id>. Nothing was changed.',
    );
  }
  const app = initializeFirebase();
  const db = getFirestore();
  const auth = getAuth();
  const projectId = app.options.projectId ?? 'unknown';
  const target = usingEmulators() ? `emulators (${projectId})` : `project ${projectId}`;

  const now = Date.now();
  const season = currentSeasonForDate(new Date(now));
  const mode = args.remove ? 'remove' : args.reset ? 'reset and seed' : 'seed';
  console.log(`Demo league ${mode} on ${target} (${args.write ? 'WRITE MODE' : 'DRY RUN'}), season ${season.name}`);

  if (args.remove || args.reset) {
    await deleteDemoData(db, { includeAccounts: args.remove, write: args.write });
  }

  if (args.remove) {
    for (const account of ACCOUNTS) {
      console.log(`  delete account ${account.email}`);
      if (!args.write) continue;
      try {
        await auth.deleteUser(account.uid);
      } catch (error) {
        if (error?.code !== 'auth/user-not-found') throw error;
      }
    }
    console.log(args.write ? 'Demo league removed.' : 'Dry run complete. Use --write to apply changes.');
    return;
  }

  const issued = await ensureAccounts(auth, { rotatePasswords: args.rotatePasswords, write: args.write });
  const ops = seedOperations(db, season, now);
  console.log(`  write ${ops.length} document(s): division, 1 level, ${DEMO_UIDS.size} players, chat, ${buildDemoMatches(season, now).length} matches`);
  if (!args.write) {
    console.log('Dry run complete. Use --write to apply changes.');
    return;
  }
  await commitInBatches(db, ops);

  console.log('Demo league ready.');
  if (issued.length > 0) {
    console.log('\nSign-in details (shown once; share them privately):');
    for (const { email, password, role } of issued) console.log(`  ${role.padEnd(15)} ${email}  ${password}`);
  } else {
    console.log('Both accounts kept their passwords. Use --rotate-passwords to issue new ones.');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    });
}
