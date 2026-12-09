import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { randomInt } from 'node:crypto';
import {
  divisionLevelMatchType,
  divisionMembershipId,
  isAdminRole,
  isDoublesMatch,
  replacePlayoffPlayer,
  toCsv,
} from '@tennis/shared';
import type { DivisionMatchType, Match, PlayoffBracket } from '@tennis/shared';
import { recalculateRankings } from '../matches/matchFunctions';
import { assertVerifiedEmail } from '../auth/verifiedEmail';
import { assertNotDemoAccount, isDemoAccount } from '../auth/demoAccount';

if (!getApps().length) initializeApp();

const callableOptions = {};

type CreateDivisionInput = {
  name?: string;
  displayName?: string;
  email?: string;
  phone?: string;
};

type JoinDivisionInput = {
  inviteCode?: string;
};

type AddPlayerInput = {
  divisionId?: string;
  email?: string;
};
type AddPlaceholderInput = {
  divisionId?: string;
  name?: string;
  email?: string;
  sendInvite?: boolean;
  seasonId?: string;
  divisionLevelId?: string;
};
type RemoveDivisionMembershipInput = {
  divisionId?: string;
  seasonId?: string;
  userId?: string;
  divisionLevelId?: string;
};
type UpsertDivisionMembershipInput = {
  divisionId?: string;
  seasonId?: string;
  divisionLevelId?: string;
  userId?: string;
  name?: string;
  email?: string;
  phone?: string;
  sendInvite?: boolean;
  role?: 'player' | 'division_leader';
  status?: 'active' | 'waitlisted';
};
type BackfillDivisionSeasonLevelInput = {
  divisionId?: string;
  seasonId?: string;
  divisionLevelId?: string;
  matchType?: 'singles' | 'doubles';
  overwriteExisting?: boolean;
};
type BackfillMissingProfilesInput = {
  divisionId?: string;
};
type MergePlayerRecordsInput = {
  divisionId?: string;
  sourceUserId?: string;
  targetUserId?: string;
  matchIds?: string[];
  targetEmail?: string;
};
type UpdateDivisionPlayerEmailInput = {
  divisionId?: string;
  userId?: string;
  email?: string;
  phone?: string;
};

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

// A same-name record in the division is treated as the player being added only
// when nothing says otherwise. If the caller supplied an email and the record
// carries a different one, they are two people who share a name, and matching
// would put the new player's membership on someone else's account.
function isSameNamePlayer(data: FirebaseFirestore.DocumentData | undefined, name: string, email: string): boolean {
  const displayName = data?.displayName;
  if (typeof displayName !== 'string' || normalizeName(displayName) !== normalizeName(name)) return false;
  const recordEmail = typeof data?.email === 'string' ? normalizeEmail(data.email) : '';
  return !email || !recordEmail || recordEmail === email;
}


export function publicProfileUpdate(input: {
  id: string;
  displayName?: unknown;
  avatarUrl?: unknown;
  divisionId?: string | null;
  role?: unknown;
  tutorialDone?: unknown;
}) {
  return {
    id: input.id,
    ...(typeof input.displayName === 'string' && input.displayName.trim() ? { displayName: input.displayName.trim() } : {}),
    ...(typeof input.avatarUrl === 'string' ? { avatarUrl: input.avatarUrl } : {}),
    ...(input.divisionId !== undefined ? { divisionId: input.divisionId } : {}),
    ...(typeof input.role === 'string' ? { role: input.role } : {}),
    ...(typeof input.tutorialDone === 'boolean' ? { tutorialDone: input.tutorialDone } : {}),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/**
 * Whether a leader-side callable may make `divisionId` the account's *active*
 * division (`users/{uid}.divisionId`).
 *
 * Leaders may add any account to their roster, but may only make their division
 * the active one when the account has none yet or already points here. Moving an
 * account that is active elsewhere would switch its owner's app to the leader's
 * division without their say, and, because the rules let a leader read the
 * private user doc of anyone whose divisionId names their division, hand the
 * leader that account's email, phone, and push tokens. Joining another division
 * stays the owner's call, through an invite or a join code.
 */
function mayAdoptActiveDivision(
  userData: FirebaseFirestore.DocumentData | undefined,
  divisionId: string,
): boolean {
  const current = userData?.divisionId;
  return current === undefined || current === null || current === '' || current === divisionId;
}

/**
 * True for accounts nobody signs in to: roster placeholders created by leaders.
 * Their contact details belong to the division; a registered account's email
 * mirrors its sign-in address and its contact details are its owner's to edit.
 */
function isPlaceholderAccount(userData: FirebaseFirestore.DocumentData | undefined): boolean {
  return userData?.isRegistered === false && userData?.accountDeleted !== true;
}

/**
 * Whether the account already belongs to the division by its owner's choice: it
 * is on the roster or leads it (it joined by code or invite, or was rostered
 * here before), or the division is its active one.
 */
function isDivisionMember(
  divisionData: FirebaseFirestore.DocumentData | undefined,
  divisionId: string,
  userId: string,
  userData: FirebaseFirestore.DocumentData | undefined,
): boolean {
  const playerIds: unknown[] = Array.isArray(divisionData?.playerIds) ? divisionData.playerIds : [];
  const leaderIds: unknown[] = Array.isArray(divisionData?.leaderIds) ? divisionData.leaderIds : [];
  return playerIds.includes(userId) || leaderIds.includes(userId) || userData?.divisionId === divisionId;
}

/**
 * Whether a leader-side callable may put this account on the division's roster.
 *
 * Any verified account can lead a division of its own (createDivision), so a
 * leader adding a registered account that has never joined would put a
 * stranger's account on a roster, into a group chat, and in reach of match
 * emails, without their say. A registered account joins through an invite or
 * the join code; until then a leader works with a placeholder carrying the
 * address, which the account takes over when it joins (claimPlaceholderByEmail,
 * acceptInvite). Placeholders created in this division and accounts already in
 * it are fair game. Admins can read every account anyway and are exempt.
 */
function mayRosterAccount(
  callerIsAdmin: boolean,
  divisionData: FirebaseFirestore.DocumentData | undefined,
  divisionId: string,
  userId: string,
  userData: FirebaseFirestore.DocumentData | undefined,
): boolean {
  if (callerIsAdmin) return true;
  if (isPlaceholderAccount(userData)) return userData?.divisionId === divisionId;
  return isDivisionMember(divisionData, divisionId, userId, userData);
}

/**
 * The account a leader means when they add a player by email, or null when a new
 * placeholder should be created. A registered account counts only when the leader
 * may roster it, so the answer never reveals whether an address belongs to a
 * registered account in some other division: both cases get a placeholder.
 */
async function findRosterTargetByEmail(
  db: FirebaseFirestore.Firestore,
  input: {
    callerIsAdmin: boolean;
    divisionData: FirebaseFirestore.DocumentData | undefined;
    divisionId: string;
    email: string;
  },
): Promise<FirebaseFirestore.QueryDocumentSnapshot | null> {
  const matches = await db.collection('users').where('email', '==', input.email).limit(20).get();
  const usable = matches.docs.filter(
    (doc) =>
      doc.data().accountDeleted !== true &&
      !doc.data().mergedIntoUserId &&
      mayRosterAccount(input.callerIsAdmin, input.divisionData, input.divisionId, doc.id, doc.data()),
  );
  return usable.find((doc) => !isPlaceholderAccount(doc.data())) ?? usable[0] ?? null;
}

/**
 * The match update that hands every reference to `sourceId` over to `targetId`,
 * or null when the match does not reference `sourceId`.
 *
 * Covers the flat fields and, for doubles, the side rosters: those decide team
 * standings credit, so leaving the old id there would keep crediting it.
 */
export function matchUpdateReplacingPlayer(
  data: FirebaseFirestore.DocumentData,
  sourceId: string,
  targetId: string,
  targetDisplayName?: string | null,
): Record<string, unknown> | null {
  const swap = (id: unknown) => (id === sourceId ? targetId : id);
  const existingPlayerIds = Array.isArray(data.playerIds)
    ? (data.playerIds as unknown[]).filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0 && id !== 'guest',
      )
    : [];
  const referencesSource =
    data.player1Id === sourceId ||
    data.player2Id === sourceId ||
    existingPlayerIds.includes(sourceId);
  if (!referencesSource) return null;

  const update: Record<string, unknown> = {
    player1Id: swap(data.player1Id),
    player2Id: swap(data.player2Id),
    playerIds: Array.from(new Set(existingPlayerIds.map((id) => swap(id) as string))),
  };
  // On a doubles match the flat names mirror the team name ("Ann / Bob"), so
  // one player's name must not replace it.
  const doubles = isDoublesMatch(data as Match);
  if (!doubles && data.player1Id === sourceId && targetDisplayName) update.player1Name = targetDisplayName;
  if (!doubles && data.player2Id === sourceId && targetDisplayName) update.player2Name = targetDisplayName;
  for (const side of ['side1', 'side2'] as const) {
    const roster = data[side]?.playerIds;
    if (Array.isArray(roster) && roster.includes(sourceId)) {
      update[side] = { ...data[side], playerIds: roster.map(swap) };
    }
  }
  return update;
}

type MatchLike = {
  status?: unknown;
  player1Name?: unknown;
  player2Name?: unknown;
  player1Id?: unknown;
  player2Id?: unknown;
  playerIds?: unknown;
};

function isEligibleForNameToIdLink(match: MatchLike): boolean {
  if (match.status !== 'completed') return false;
  const player1NameValid = typeof match.player1Name === 'string' && match.player1Name.trim().length > 0;
  const player2NameValid = typeof match.player2Name === 'string' && match.player2Name.trim().length > 0;
  if (!player1NameValid && !player2NameValid) return false;
  if (match.player1Id !== undefined && typeof match.player1Id !== 'string') return false;
  if (match.player2Id !== undefined && typeof match.player2Id !== 'string') return false;
  if (match.playerIds !== undefined && !Array.isArray(match.playerIds)) return false;
  return true;
}


function addRosterUserToLookup(
  lookup: Map<string, { userId: string; displayName: string; email?: string; phone?: string }>,
  userId: string,
  data: FirebaseFirestore.DocumentData | undefined,
) {
  const displayName = typeof data?.displayName === 'string' ? data.displayName.trim() : '';
  if (!displayName) return;
  lookup.set(normalizeName(displayName), {
    userId,
    displayName,
    email: typeof data?.email === 'string' ? data.email : undefined,
    phone: typeof data?.phone === 'string' ? data.phone : undefined,
  });
}

function matchUpdateForRosterLookup(
  data: FirebaseFirestore.DocumentData,
  rosterByName: Map<string, { userId: string; displayName: string; email?: string; phone?: string }>,
): { updateData: Record<string, unknown>; linkedUserIds: string[] } {
  const updateData: Record<string, unknown> = {};
  const linkedUserIds: string[] = [];
  const existingPlayerIds = Array.isArray(data.playerIds)
    ? data.playerIds.filter((id: unknown): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];
  const nextPlayerIds = new Set(existingPlayerIds);

  const maybeLinkSide = (idField: 'player1Id' | 'player2Id', nameField: 'player1Name' | 'player2Name') => {
    const currentId = typeof data[idField] === 'string' ? data[idField].trim() : '';
    if (currentId && currentId !== 'guest') {
      linkedUserIds.push(currentId);
      nextPlayerIds.add(currentId);
      return;
    }
    const name = typeof data[nameField] === 'string' ? normalizeName(data[nameField]) : '';
    const rosterUser = name ? rosterByName.get(name) : undefined;
    if (!rosterUser) return;
    updateData[idField] = rosterUser.userId;
    linkedUserIds.push(rosterUser.userId);
    nextPlayerIds.add(rosterUser.userId);
  };

  maybeLinkSide('player1Id', 'player1Name');
  if (data.player2IsGuest !== true) {
    maybeLinkSide('player2Id', 'player2Name');
  }

  if (nextPlayerIds.size !== existingPlayerIds.length || [...nextPlayerIds].some((id) => !existingPlayerIds.includes(id))) {
    updateData.playerIds = [...nextPlayerIds];
  }

  return { updateData, linkedUserIds };
}

function randomInviteCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i += 1) {
    code += alphabet[randomInt(0, alphabet.length)];
  }
  return code;
}

async function uniqueInviteCode(
  db: FirebaseFirestore.Firestore,
): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = randomInviteCode();
    const existing = await db
      .collection('divisions')
      .where('inviteCode', '==', code)
      .limit(1)
      .get();
    if (existing.empty) return code;
  }
  throw new HttpsError('internal', 'Could not generate a unique invite code.');
}

export async function addUserToDivisionChannel(
  db: FirebaseFirestore.Firestore,
  divisionId: string,
  uid: string,
) {
  const channels = await db
    .collection('channels')
    .where('type', '==', 'division')
    .where('divisionId', '==', divisionId)
    .limit(1)
    .get();

  if (!channels.empty) {
    await channels.docs[0].ref.update({
      participantIds: FieldValue.arrayUnion(uid),
    });
  }
}

// The division chat's participantIds is what the rules check for read and
// post access, and what onNewMessage notifies, so a player leaving the
// division must leave it too.
async function removeUserFromDivisionChannel(
  db: FirebaseFirestore.Firestore,
  divisionId: string,
  uid: string,
) {
  const channels = await db
    .collection('channels')
    .where('type', '==', 'division')
    .where('divisionId', '==', divisionId)
    .get();

  await Promise.all(
    channels.docs.map((doc) =>
      doc.ref.update({ participantIds: FieldValue.arrayRemove(uid) }),
    ),
  );
}

async function requireDivisionLeaderOrAdmin(
  db: FirebaseFirestore.Firestore,
  uid: string,
  divisionId: string,
) {
  const [userSnap, divisionSnap] = await Promise.all([
    db.collection('users').doc(uid).get(),
    db.collection('divisions').doc(divisionId).get(),
  ]);

  if (!divisionSnap.exists) {
    throw new HttpsError('not-found', 'Division not found.');
  }

  const isAdmin = isAdminRole(userSnap.data()?.role);
  const isLeader = (divisionSnap.data()?.leaderIds ?? []).includes(uid);
  if (!isAdmin && !isLeader) {
    throw new HttpsError(
      'permission-denied',
      'Only division leaders can manage players.',
    );
  }

  return Object.assign(divisionSnap, { callerIsAdmin: isAdmin });
}


async function assertDivisionLevel(
  db: FirebaseFirestore.Firestore,
  divisionId: string,
  seasonId: string,
  divisionLevelId: string,
) {
  const levelSnap = await db
    .collection('divisions')
    .doc(divisionId)
    .collection('levels')
    .doc(divisionLevelId)
    .get();
  const level = levelSnap.data();
  if (!levelSnap.exists || level?.seasonId !== seasonId) {
    throw new HttpsError('failed-precondition', 'Selected division level is not available for that season.');
  }
  return level;
}

/**
 * The membership statuses that still place a player on a season's roster. `removed` is the
 * archive tombstone; everything else here must be found by the archive/remove passes, or a
 * waitlisted player becomes impossible to move or take off the roster.
 */
const ROSTERED_MEMBERSHIP_STATUSES = ['active', 'waitlisted'] as const;

/**
 * Archives the rostered memberships a player holds for a season in levels of `matchType`,
 * except `keepMembershipId`. Called by `upsertMembershipDocument` so that *every* write path
 * leaves a player with at most one live membership per match type per season: one singles
 * level and one doubles level can sit side by side, but writing a second singles level is a
 * move. Skipping this pass is what once let a player hold two rows in one table and render
 * twice on the admin roster.
 *
 * A membership whose level no longer exists, or belongs to another season, is retired too:
 * nothing can show or play it.
 */
async function archivePriorMemberships(
  db: FirebaseFirestore.Firestore,
  input: {
    divisionId: string;
    seasonId: string;
    userId: string;
    matchType: DivisionMatchType;
    keepMembershipId?: string;
  },
): Promise<number> {
  const divisionRef = db.collection('divisions').doc(input.divisionId);
  const priorMemberships = await divisionRef
    .collection('memberships')
    .where('userId', '==', input.userId)
    .where('seasonId', '==', input.seasonId)
    .where('status', 'in', [...ROSTERED_MEMBERSHIP_STATUSES])
    .get();

  const others = priorMemberships.docs.filter((docSnap) => docSnap.id !== input.keepMembershipId);
  if (others.length === 0) return 0;

  const levelIds = [
    ...new Set(
      others
        .map((docSnap) => docSnap.data()?.divisionLevelId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  ];
  const levelSnaps = await Promise.all(levelIds.map((id) => divisionRef.collection('levels').doc(id).get()));
  const levelById = new Map(levelSnaps.map((snap) => [snap.id, snap.exists ? snap.data() : undefined]));

  const targets = others.filter((docSnap) => {
    const levelId = docSnap.data()?.divisionLevelId;
    const level = typeof levelId === 'string' ? levelById.get(levelId) : undefined;
    if (!level || level.seasonId !== input.seasonId) return true;
    return divisionLevelMatchType(level) === input.matchType;
  });
  if (targets.length === 0) return 0;

  const batch = db.batch();
  targets.forEach((docSnap) => {
    batch.set(
      docSnap.ref,
      {
        status: 'removed',
        emailSnapshot: FieldValue.delete(),
        phoneSnapshot: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  });
  await batch.commit();
  return targets.length;
}

/**
 * The roster's copy of a player's email and phone, at
 * `divisions/{divisionId}/memberContacts/{userId}`. The rules let only the
 * division's leaders and admins read it. It replaces the `emailSnapshot` and
 * `phoneSnapshot` fields membership documents used to carry, which every
 * rostered player could read.
 */
export function memberContactRef(db: FirebaseFirestore.Firestore, divisionId: string, userId: string) {
  return db.collection('divisions').doc(divisionId).collection('memberContacts').doc(userId);
}

async function writeMemberContact(
  db: FirebaseFirestore.Firestore,
  divisionId: string,
  userId: string,
  contact: { email?: string; phone?: string },
): Promise<void> {
  const email = contact.email ? normalizeEmail(contact.email) : '';
  const phone = contact.phone?.trim() ?? '';
  if (!email && !phone) return;
  await memberContactRef(db, divisionId, userId).set(
    {
      userId,
      divisionId,
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
}

async function readMemberContact(
  db: FirebaseFirestore.Firestore,
  divisionId: string,
  userId: string,
): Promise<{ email?: string; phone?: string }> {
  const data = (await memberContactRef(db, divisionId, userId).get()).data() ?? {};
  return {
    ...(typeof data.email === 'string' ? { email: data.email } : {}),
    ...(typeof data.phone === 'string' ? { phone: data.phone } : {}),
  };
}

async function upsertMembershipDocument(
  db: FirebaseFirestore.Firestore,
  input: {
    divisionId: string;
    seasonId: string;
    divisionLevelId: string;
    userId: string;
    displayName: string;
    email?: string;
    phone?: string;
    assignedBy: string;
    source: 'registered_user' | 'placeholder' | 'imported' | 'migration';
    role?: 'player' | 'division_leader';
    status?: 'active' | 'waitlisted';
  },
): Promise<string> {
  const level = await assertDivisionLevel(db, input.divisionId, input.seasonId, input.divisionLevelId);
  const membershipId = divisionMembershipId(input.seasonId, input.divisionLevelId, input.userId);
  // Retire the player's other live membership of this level's match type before writing the
  // new one, so moving between singles levels (or between doubles levels) can never leave two
  // rows in one table. A membership of the other match type stays: a player can be in one
  // singles level and one doubles level in the same season.
  await archivePriorMemberships(db, {
    divisionId: input.divisionId,
    seasonId: input.seasonId,
    userId: input.userId,
    matchType: divisionLevelMatchType(level),
    keepMembershipId: membershipId,
  });
  const ref = db
    .collection('divisions')
    .doc(input.divisionId)
    .collection('memberships')
    .doc(membershipId);
  const snap = await ref.get();
  await writeMemberContact(db, input.divisionId, input.userId, { email: input.email, phone: input.phone });
  await ref.set(
    {
      id: membershipId,
      divisionId: input.divisionId,
      seasonId: input.seasonId,
      divisionLevelId: input.divisionLevelId,
      userId: input.userId,
      displayNameSnapshot: input.displayName,
      // Every rostered player can read membership documents, so contact details
      // never go on them; they live in the leader-only memberContacts record.
      // Deleting here also clears the copies older writes left behind.
      emailSnapshot: FieldValue.delete(),
      phoneSnapshot: FieldValue.delete(),
      role: input.role ?? 'player',
      status: input.status ?? 'active',
      source: input.source,
      assignedBy: input.assignedBy,
      createdAt: snap.exists ? snap.data()?.createdAt ?? FieldValue.serverTimestamp() : FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
  return membershipId;
}

/**
 * Rewrites every unfinished playoff bracket in the division that names the
 * placeholder, so its seat, seed, and name pass to the real account. The
 * matches are rewritten separately; without this the bracket kept the
 * placeholder id and refused the real account's win, and stalled.
 * Returns how many brackets changed.
 */
export async function transferPlaceholderPlayoffSeats(
  db: FirebaseFirestore.Firestore,
  input: { divisionId: string; placeholderId: string; targetId: string; targetDisplayName?: string },
): Promise<number> {
  const { divisionId, placeholderId, targetId, targetDisplayName } = input;
  const brackets = await db
    .collection('divisions')
    .doc(divisionId)
    .collection('playoffBrackets')
    .where('status', '==', 'in_progress')
    .get();
  let changed = 0;
  for (const bracketDoc of brackets.docs) {
    const updated = await db.runTransaction(async (tx) => {
      const bracket = (await tx.get(bracketDoc.ref)).data() as PlayoffBracket | undefined;
      if (!bracket || bracket.status !== 'in_progress') return false;
      const replaced = replacePlayoffPlayer(bracket, placeholderId, targetId, targetDisplayName || undefined);
      if (!replaced) return false;
      tx.update(bracketDoc.ref, { ...replaced, updatedAt: Date.now() });
      return true;
    });
    if (updated) changed += 1;
  }
  return changed;
}

/**
 * Hands a placeholder's division history to the real account that replaced it:
 * every match in the division that names the placeholder, and every rostered
 * membership it holds. Returns how many matches moved.
 *
 * Marking the placeholder merged is not enough on its own. Its matches keep
 * naming it, so it stays in the standings, the real account starts with no
 * history, and the roster shows both.
 */
export async function transferPlaceholderRecords(
  db: FirebaseFirestore.Firestore,
  input: { divisionId: string; placeholderId: string; targetId: string; targetDisplayName?: string },
): Promise<number> {
  const { divisionId, placeholderId, targetId, targetDisplayName } = input;
  const matches = await db
    .collection('matches')
    .where('divisionId', '==', divisionId)
    .where('playerIds', 'array-contains', placeholderId)
    .get();
  let moved = 0;
  for (let i = 0; i < matches.docs.length; i += 400) {
    const batch = db.batch();
    matches.docs.slice(i, i + 400).forEach((matchDoc) => {
      const update = matchUpdateReplacingPlayer(matchDoc.data(), placeholderId, targetId, targetDisplayName);
      if (!update) return;
      batch.update(matchDoc.ref, update);
      moved += 1;
    });
    await batch.commit();
  }

  await transferPlaceholderPlayoffSeats(db, { divisionId, placeholderId, targetId, targetDisplayName });

  const memberships = await db
    .collection('divisions')
    .doc(divisionId)
    .collection('memberships')
    .where('userId', '==', placeholderId)
    .where('status', 'in', [...ROSTERED_MEMBERSHIP_STATUSES])
    .get();
  const placeholderContact = memberships.empty ? {} : await readMemberContact(db, divisionId, placeholderId);
  for (const membershipDoc of memberships.docs) {
    const membership = membershipDoc.data();
    if (typeof membership.seasonId !== 'string' || typeof membership.divisionLevelId !== 'string') continue;
    await upsertMembershipDocument(db, {
      divisionId,
      seasonId: membership.seasonId,
      divisionLevelId: membership.divisionLevelId,
      userId: targetId,
      displayName: targetDisplayName || membership.displayNameSnapshot || targetId,
      email: placeholderContact.email ?? membership.emailSnapshot,
      phone: placeholderContact.phone ?? membership.phoneSnapshot,
      assignedBy: typeof membership.assignedBy === 'string' ? membership.assignedBy : targetId,
      source: 'registered_user',
      role: membership.role === 'division_leader' ? 'division_leader' : 'player',
      status: membership.status === 'waitlisted' ? 'waitlisted' : 'active',
    });
    await membershipDoc.ref.set(
      { status: 'removed', mergedIntoUserId: targetId, updatedAt: FieldValue.serverTimestamp() },
      { merge: true },
    );
  }
  return moved;
}

export const createDivision = onCall(callableOptions, async (request) => {
  assertVerifiedEmail(request.auth);
  assertNotDemoAccount(request.auth, 'create divisions');
  if (!request.auth) {
    throw new HttpsError(
      'unauthenticated',
      'You must be signed in to create a division.',
    );
  }

  const { name, displayName } = (request.data ??
    {}) as CreateDivisionInput;
  const safeName = name?.trim();
  if (!safeName) {
    throw new HttpsError('invalid-argument', 'Division name is required.');
  }

  const db = getFirestore();
  const uid = request.auth.uid;
  // The stored email is what leader-side lookups match on, so it comes from the
  // verified sign-in token, never from the request.
  const tokenEmail = request.auth.token.email ? normalizeEmail(request.auth.token.email) : '';
  const now = FieldValue.serverTimestamp();
  const inviteCode = await uniqueInviteCode(db);

  const divisionRef = db.collection('divisions').doc();
  const channelRef = db.collection('channels').doc();
  const userRef = db.collection('users').doc(uid);

  await db.runTransaction(async (tx) => {
    const currentRole = (await tx.get(userRef)).data()?.role;
    // Leading a division raises a player to division_leader, but must never
    // demote an admin or app developer who creates one from the admin page.
    const role = currentRole === undefined || currentRole === 'player' ? 'division_leader' : currentRole;

    tx.set(divisionRef, {
      name: safeName,
      inviteCode,
      leaderIds: [uid],
      playerIds: [uid],
      createdAt: now,
      updatedAt: now,
    });

    tx.set(
      userRef,
      {
        ...(displayName ? { displayName } : {}),
        ...(tokenEmail ? { email: tokenEmail } : {}),
        divisionId: divisionRef.id,
        role,
        updatedAt: now,
      },
      { merge: true },
    );

    tx.set(
      db.collection('profiles').doc(uid),
      publicProfileUpdate({
        id: uid,
        displayName,
        divisionId: divisionRef.id,
        role,
      }),
      { merge: true },
    );

    tx.set(channelRef, {
      type: 'division',
      name: `${safeName} Chat`,
      divisionId: divisionRef.id,
      participantIds: [uid],
      createdAt: Date.now(),
    });
  });

  return { divisionId: divisionRef.id, inviteCode };
});

export const joinDivisionByCode = onCall(callableOptions, async (request) => {
  assertVerifiedEmail(request.auth);
  if (!request.auth) {
    throw new HttpsError(
      'unauthenticated',
      'You must be signed in to join a division.',
    );
  }

  const { inviteCode } = (request.data ?? {}) as JoinDivisionInput;
  const safeCode = inviteCode?.trim().toUpperCase();
  if (!safeCode) {
    throw new HttpsError('invalid-argument', 'Invite code is required.');
  }

  const db = getFirestore();
  const uid = request.auth.uid;
  const snap = await db
    .collection('divisions')
    .where('inviteCode', '==', safeCode)
    .limit(1)
    .get();
  if (snap.empty) {
    throw new HttpsError('not-found', 'Invalid invite code.');
  }

  const divisionRef = snap.docs[0].ref;
  const division = snap.docs[0].data();
  // The demo league is led by an account whose password is shared for tours. A real
  // account in it would hand that leader its private user document, and a demo account
  // in a real division would put a shared login on a real roster.
  if ((division.isDemo === true) !== isDemoAccount(request.auth)) {
    throw new HttpsError(
      'permission-denied',
      division.isDemo === true
        ? 'The demo league is for demo accounts only.'
        : "Demo accounts can't join a league division.",
    );
  }

  await db.runTransaction(async (tx) => {
    const userRef = db.collection('users').doc(uid);
    // The profile mirrors the account's real role. Writing 'player' here showed a leader
    // or admin who joined another division as a player until the next profile write.
    const currentRole = (await tx.get(userRef)).data()?.role;
    tx.update(divisionRef, {
      playerIds: FieldValue.arrayUnion(uid),
      updatedAt: FieldValue.serverTimestamp(),
    });
    tx.set(
      userRef,
      {
        divisionId: divisionRef.id,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    tx.set(
      db.collection('profiles').doc(uid),
      publicProfileUpdate({
        id: uid,
        displayName: request.auth?.token.name,
        divisionId: divisionRef.id,
        role: typeof currentRole === 'string' ? currentRole : 'player',
      }),
      { merge: true },
    );
  });

  await addUserToDivisionChannel(db, divisionRef.id, uid);

  // A leader may have pre-built the roster with a placeholder for this player
  // and recorded matches against it. acceptInvite hands that history over, but
  // a player who joins by code never passes through it, so without this they
  // appeared twice on the roster and in the standings. The code is shared with
  // the whole division, so only a verified address may claim a placeholder.
  const tokenEmail = request.auth.token.email ? normalizeEmail(request.auth.token.email) : '';
  if (tokenEmail && request.auth.token.email_verified === true) {
    await claimPlaceholderByEmail(db, {
      divisionId: divisionRef.id,
      email: tokenEmail,
      targetId: uid,
      targetDisplayName: request.auth.token.name,
    });
  }

  return { divisionId: divisionRef.id, divisionName: division.name };
});

async function claimPlaceholderByEmail(
  db: FirebaseFirestore.Firestore,
  input: { divisionId: string; email: string; targetId: string; targetDisplayName?: string },
): Promise<void> {
  const { divisionId, email, targetId, targetDisplayName } = input;
  const placeholderSnap = await db
    .collection('users')
    .where('divisionId', '==', divisionId)
    .where('email', '==', email)
    .where('isRegistered', '==', false)
    .limit(1)
    .get();
  if (placeholderSnap.empty) return;
  const placeholderRef = placeholderSnap.docs[0].ref;
  if (placeholderRef.id === targetId || !isPlaceholderAccount(placeholderSnap.docs[0].data())) return;

  const movedMatches = await transferPlaceholderRecords(db, {
    divisionId,
    placeholderId: placeholderRef.id,
    targetId,
    targetDisplayName,
  });
  const batch = db.batch();
  batch.update(db.collection('divisions').doc(divisionId), {
    playerIds: FieldValue.arrayRemove(placeholderRef.id),
    updatedAt: FieldValue.serverTimestamp(),
  });
  batch.set(
    placeholderRef,
    {
      divisionId: null,
      inviteStatus: 'registered',
      isRegistered: true,
      mergedIntoUserId: targetId,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
  await batch.commit();
  if (movedMatches > 0) {
    await recalculateRankings(divisionId);
  }
}

export const addPlayerToDivisionByEmail = onCall(callableOptions, async (request) => {
  assertVerifiedEmail(request.auth);
  assertNotDemoAccount(request.auth, 'add players by email');
  if (!request.auth) {
    throw new HttpsError(
      'unauthenticated',
      'You must be signed in to manage players.',
    );
  }

  const { divisionId, email } = (request.data ?? {}) as AddPlayerInput;
  const safeDivisionId = divisionId?.trim();
  const safeEmail = email ? normalizeEmail(email) : '';
  if (!safeDivisionId || !safeEmail) {
    throw new HttpsError(
      'invalid-argument',
      'Division and email are required.',
    );
  }

  const db = getFirestore();
  const divisionSnap = await requireDivisionLeaderOrAdmin(db, request.auth.uid, safeDivisionId);

  // Only an account that already belongs to the division (or any account, for an admin)
  // can be added this way. An unknown address and a registered account that hasn't joined
  // get the same answer, so the callable can't be used to find out who has an account.
  const target = await findRosterTargetByEmail(db, {
    callerIsAdmin: divisionSnap.callerIsAdmin,
    divisionData: divisionSnap.data(),
    divisionId: safeDivisionId,
    email: safeEmail,
  });
  if (!target || isPlaceholderAccount(target.data())) {
    throw new HttpsError(
      'failed-precondition',
      'Players join a division through an invite or its join code. Send them an invite instead.',
    );
  }

  const userId = target.id;
  const userData = target.data();
  const adoptsDivision = mayAdoptActiveDivision(userData, safeDivisionId);
  await db.runTransaction(async (tx) => {
    tx.update(db.collection('divisions').doc(safeDivisionId), {
      playerIds: FieldValue.arrayUnion(userId),
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (!adoptsDivision) return;
    tx.set(
      db.collection('users').doc(userId),
      {
        divisionId: safeDivisionId,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    tx.set(
      db.collection('profiles').doc(userId),
      publicProfileUpdate({
        id: userId,
        displayName: userData?.displayName,
        avatarUrl: userData?.avatarUrl,
        divisionId: safeDivisionId,
        role: userData?.role ?? 'player',
        tutorialDone: userData?.tutorialDone,
      }),
      { merge: true },
    );
  });

  await addUserToDivisionChannel(db, safeDivisionId, userId);

  return { success: true, userId };
});


export const addDivisionMemberPlaceholder = onCall(callableOptions, async (request) => {
  assertVerifiedEmail(request.auth);
  const { divisionId, name, email, sendInvite, seasonId, divisionLevelId } = (request.data ?? {}) as AddPlaceholderInput;
  const safeDivisionId = divisionId?.trim();
  const safeName = name?.trim();
  const safeEmail = email ? normalizeEmail(email) : '';
  const safeSeasonId = seasonId?.trim();
  const safeDivisionLevelId = divisionLevelId?.trim();

  try {
    if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in to manage players.');
    const uid = request.auth.uid;
    if (!safeDivisionId || !safeName) {
      throw new HttpsError('invalid-argument', 'Division and name are required.');
    }
    const db = getFirestore();
    const divisionSnap = await requireDivisionLeaderOrAdmin(db, uid, safeDivisionId);
    const maybeUpsertMembership = async (targetUserId: string, displayName: string, source: 'registered_user' | 'placeholder') => {
      if (!safeSeasonId || !safeDivisionLevelId) return undefined;
      return upsertMembershipDocument(db, {
        divisionId: safeDivisionId,
        seasonId: safeSeasonId,
        divisionLevelId: safeDivisionLevelId,
        userId: targetUserId,
        displayName,
        email: safeEmail,
        assignedBy: uid,
        source,
      });
    };
    if (safeEmail) {
      // A registered account that hasn't joined the division gets a placeholder like any
      // unknown address; it takes the placeholder over when it accepts an invite or joins.
      const existing = await findRosterTargetByEmail(db, {
        callerIsAdmin: divisionSnap.callerIsAdmin,
        divisionData: divisionSnap.data(),
        divisionId: safeDivisionId,
        email: safeEmail,
      });
      if (existing) {
        const existingUserId = existing.id;
        const existingUserData = existing.data();
        const existingIsPlaceholder = isPlaceholderAccount(existingUserData);
        const adoptsDivision = !existingIsPlaceholder && mayAdoptActiveDivision(existingUserData, safeDivisionId);
        await db.runTransaction(async (tx) => {
          tx.set(
            db.collection('divisions').doc(safeDivisionId),
            {
              playerIds: FieldValue.arrayUnion(existingUserId),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
          if (!adoptsDivision) return;
          tx.set(
            db.collection('users').doc(existingUserId),
            {
              divisionId: safeDivisionId,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
          tx.set(
            db.collection('profiles').doc(existingUserId),
            publicProfileUpdate({
              id: existingUserId,
              displayName: existingUserData?.displayName,
              avatarUrl: existingUserData?.avatarUrl,
              divisionId: safeDivisionId,
              role: existingUserData?.role ?? 'player',
            }),
            { merge: true },
          );
        });
        await addUserToDivisionChannel(db, safeDivisionId, existingUserId);
        const existingDisplayName = existingUserData?.displayName ?? safeName;
        const membershipId = await maybeUpsertMembership(
          existingUserId,
          existingDisplayName,
          existingIsPlaceholder ? 'placeholder' : 'registered_user',
        );
        return { success: true, userId: existingUserId, createdPlaceholder: false, membershipId };
      }
    }
    const existingByName = await db
      .collection('users')
      .where('divisionId', '==', safeDivisionId)
      .get();
    const exactNameMatch = existingByName.docs.find((doc) => isSameNamePlayer(doc.data(), safeName, safeEmail));
    if (exactNameMatch) {
      await db.collection('divisions').doc(safeDivisionId).set(
        {
          playerIds: FieldValue.arrayUnion(exactNameMatch.id),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      await addUserToDivisionChannel(db, safeDivisionId, exactNameMatch.id);
      const membershipId = await maybeUpsertMembership(exactNameMatch.id, safeName, 'registered_user');
      return { success: true, userId: exactNameMatch.id, createdPlaceholder: false, membershipId };
    }
    const now = Date.now();
    const placeholderRef = db.collection('users').doc();
    await db.runTransaction(async (tx) => {
      tx.set(placeholderRef, {
        id: placeholderRef.id,
        displayName: safeName,
        email: safeEmail,
        phone: null,
        avatarUrl: null,
        contactPreferences: { allowEmail: true, allowSMS: false, allowInApp: true },
        divisionId: safeDivisionId,
        role: 'player',
        fcmTokens: [],
        tipsEnabled: true,
        isRegistered: false,
        inviteStatus: sendInvite && safeEmail ? 'invite_sent' : 'none',
        invitedAt: sendInvite && safeEmail ? now : null,
        invitedBy: sendInvite && safeEmail ? uid : null,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      tx.set(
        db.collection('divisions').doc(safeDivisionId),
        {
          playerIds: FieldValue.arrayUnion(placeholderRef.id),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    });
    const historicalMatches = await db
      .collection('matches')
      .where('divisionId', '==', safeDivisionId)
      .where('status', '==', 'completed')
      .get();
    const readNormalizedName = (value: unknown): string =>
      typeof value === 'string' ? normalizeName(value) : '';
    const targetName = normalizeName(safeName);
    const matchUpdates = historicalMatches.docs
      .map((doc) => {
        const data = doc.data() as MatchLike;
        if (!isEligibleForNameToIdLink(data)) return null;
        let touched = false;
        const updateData: Record<string, unknown> = {};
        if (!data.player1Id && readNormalizedName(data.player1Name) === targetName) {
          updateData.player1Id = placeholderRef.id;
          touched = true;
        }
        if (!data.player2Id && readNormalizedName(data.player2Name) === targetName) {
          updateData.player2Id = placeholderRef.id;
          touched = true;
        }
        if (touched) {
          const existingPlayerIds = Array.isArray(data.playerIds) ? data.playerIds : [];
          updateData.playerIds = Array.from(new Set([...existingPlayerIds, placeholderRef.id]));
          return { ref: doc.ref, updateData };
        }
        return null;
      })
      .filter((item): item is { ref: FirebaseFirestore.DocumentReference; updateData: Record<string, unknown> } => item !== null);

    for (let i = 0; i < matchUpdates.length; i += 400) {
      const batch = db.batch();
      matchUpdates.slice(i, i + 400).forEach(({ ref, updateData }) => batch.update(ref, updateData));
      await batch.commit();
    }
    if (matchUpdates.length > 0) {
      await recalculateRankings(safeDivisionId);
    }
    const membershipId = await maybeUpsertMembership(placeholderRef.id, safeName, 'placeholder');

    return {
      success: true,
      userId: placeholderRef.id,
      createdPlaceholder: true,
      linkedHistoricalMatches: matchUpdates.length,
      membershipId,
    };
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    logger.error('addDivisionMemberPlaceholder failed', {
      errorMessage: error instanceof Error ? error.message : String(error),
      divisionId: safeDivisionId ?? null,
      hasEmail: Boolean(safeEmail),
      hasSeasonId: Boolean(safeSeasonId),
      hasDivisionLevelId: Boolean(safeDivisionLevelId),
      uid: request.auth?.uid ?? null,
    });
    throw new HttpsError('internal', 'Could not add member. Please retry or contact support.');
  }
});

export const mergeDivisionPlayerRecords = onCall(callableOptions, async (request) => {
  assertVerifiedEmail(request.auth);
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in to manage players.');
  }
  const { divisionId, sourceUserId, targetUserId, matchIds, targetEmail } = (request.data ?? {}) as MergePlayerRecordsInput;
  const safeDivisionId = divisionId?.trim();
  const safeSourceUserId = sourceUserId?.trim();
  const safeTargetUserId = targetUserId?.trim();
  if (!safeDivisionId || !safeTargetUserId) {
    throw new HttpsError('invalid-argument', 'Division and target user ID are required.');
  }
  if (safeSourceUserId && safeSourceUserId === safeTargetUserId) {
    throw new HttpsError('invalid-argument', 'Source and target users must be different.');
  }

  const db = getFirestore();
  const divisionSnap = await requireDivisionLeaderOrAdmin(
    db,
    request.auth.uid,
    safeDivisionId,
  );
  const divisionPlayerIds = (divisionSnap.data()?.playerIds ?? []) as string[];

  const [sourceSnap, targetSnap] = await Promise.all([
    safeSourceUserId ? db.collection('users').doc(safeSourceUserId).get() : null,
    db.collection('users').doc(safeTargetUserId).get(),
  ]);
  if ((!sourceSnap && safeSourceUserId) || (sourceSnap && !sourceSnap.exists) || !targetSnap.exists) {
    throw new HttpsError('not-found', 'One or both users were not found.');
  }
  const sourceDivisionId = sourceSnap?.data()?.divisionId;
  const targetDivisionId = targetSnap.data()?.divisionId;
  const sourceRole = sourceSnap?.data()?.role;
  const divisionLeaderIds = (divisionSnap.data()?.leaderIds ?? []) as string[];
  const sourceIsPrivileged =
    sourceRole === 'admin' ||
    sourceRole === 'division_leader' ||
    (safeSourceUserId ? divisionLeaderIds.includes(safeSourceUserId) : false);
  const targetIsDivisionMember =
    divisionPlayerIds.includes(safeTargetUserId) || targetDivisionId === safeDivisionId;
  if (
    (safeSourceUserId && !divisionPlayerIds.includes(safeSourceUserId)) ||
    (safeSourceUserId && !divisionPlayerIds.includes(safeTargetUserId)) ||
    !targetIsDivisionMember ||
    (safeSourceUserId && sourceDivisionId !== safeDivisionId)
  ) {
    throw new HttpsError(
      'failed-precondition',
      safeSourceUserId
        ? 'Both source and target users must already be active members of this division.'
        : 'Target user must already belong to this division.',
    );
  }
  const targetDisplayName = targetSnap.data()?.displayName ?? null;
  const normalizedTargetDisplayName = typeof targetDisplayName === 'string' ? normalizeName(targetDisplayName) : '';
  const safeTargetEmail = typeof targetEmail === 'string' ? normalizeEmail(targetEmail) : '';

  const onlyMatchIds = Array.isArray(matchIds)
    ? new Set(matchIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))
    : null;
  let docsToUpdate: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  if (onlyMatchIds && onlyMatchIds.size > 0) {
    const docs = await Promise.all(Array.from(onlyMatchIds).map((id) => db.collection('matches').doc(id).get()));
    docsToUpdate = docs.filter((d): d is FirebaseFirestore.QueryDocumentSnapshot => d.exists && d.data()?.divisionId === safeDivisionId);
  } else if (safeSourceUserId) {
    const matches = await db
      .collection('matches')
      .where('divisionId', '==', safeDivisionId)
      .where('playerIds', 'array-contains', safeSourceUserId)
      .get();
    docsToUpdate = matches.docs;
  } else {
    throw new HttpsError('invalid-argument', 'Select at least one match when source user is not provided.');
  }

  // Remove the source from the division chat before any batch commit starts.
  // Once the commits land the source is no longer an active member, so a
  // retry would stop at the membership check and never reach a cleanup that
  // had failed. Removing first keeps a failed merge retryable, and the
  // removal is idempotent.
  if (safeSourceUserId && !sourceIsPrivileged) {
    await removeUserFromDivisionChannel(db, safeDivisionId, safeSourceUserId);
  }

  const maxWritesPerBatch = 450;
  let batch = db.batch();
  let writesInBatch = 0;
  const commits: Array<Promise<FirebaseFirestore.WriteResult[]>> = [];
  const commitAndRotate = () => {
    commits.push(batch.commit());
    batch = db.batch();
    writesInBatch = 0;
  };

  let updatedMatches = 0;
  const linkedDivisionPlayerIds = new Set<string>([safeTargetUserId]);
  docsToUpdate.forEach((matchDoc) => {
    const data = matchDoc.data();
    if (safeSourceUserId) {
      const replaced = matchUpdateReplacingPlayer(data, safeSourceUserId, safeTargetUserId, targetDisplayName);
      if (!replaced) return;
      (replaced.playerIds as string[]).forEach((id) => linkedDivisionPlayerIds.add(id));
      batch.update(matchDoc.ref, replaced);
      updatedMatches += 1;
      writesInBatch += 1;
      if (writesInBatch >= maxWritesPerBatch) {
        commitAndRotate();
      }
      return;
    }
    const player1Name = typeof data.player1Name === 'string' ? data.player1Name : '';
    const player2Name = typeof data.player2Name === 'string' ? data.player2Name : '';
    const player1LooksLikeTarget =
      normalizedTargetDisplayName.length > 0 &&
      normalizeName(player1Name) === normalizedTargetDisplayName;
    const player2LooksLikeTarget =
      normalizedTargetDisplayName.length > 0 &&
      normalizeName(player2Name) === normalizedTargetDisplayName;
    const existingPlayerIds = Array.isArray(data.playerIds)
      ? (data.playerIds as string[]).filter(
          (id) => typeof id === 'string' && id.trim() && id !== 'guest',
        )
      : [];
    const attachedPlayerIds = new Set(existingPlayerIds);
    const player1HasAttachedProfile =
      typeof data.player1Id === 'string' &&
      data.player1Id !== 'guest' &&
      attachedPlayerIds.has(data.player1Id);
    const player2HasAttachedProfile =
      typeof data.player2Id === 'string' &&
      data.player2Id !== 'guest' &&
      attachedPlayerIds.has(data.player2Id);
    if (!safeSourceUserId && (attachedPlayerIds.has(safeTargetUserId) || attachedPlayerIds.size >= 2)) {
      return;
    }

    const shouldAttachPlayer1 = !safeSourceUserId && (
      player1LooksLikeTarget || (!player1HasAttachedProfile && player2HasAttachedProfile)
    );
    const shouldAttachPlayer2 = !safeSourceUserId && (
      player2LooksLikeTarget || (!player2HasAttachedProfile && player1HasAttachedProfile)
    );
    const nextPlayer1Id = safeSourceUserId
      ? (data.player1Id === safeSourceUserId ? safeTargetUserId : data.player1Id)
      : (shouldAttachPlayer1 ? safeTargetUserId : data.player1Id);
    const nextPlayer2Id = safeSourceUserId
      ? (data.player2Id === safeSourceUserId ? safeTargetUserId : data.player2Id)
      : (shouldAttachPlayer2 ? safeTargetUserId : data.player2Id);
    const nextPlayerIds = Array.from(
      new Set(
        [
          ...existingPlayerIds.map((id) => {
            if (safeSourceUserId) {
              return id === safeSourceUserId ? safeTargetUserId : id;
            }
            if (id === data.player1Id && shouldAttachPlayer1) {
              return safeTargetUserId;
            }
            if (id === data.player2Id && shouldAttachPlayer2) {
              return safeTargetUserId;
            }
            return id;
          }),
          ...(!safeSourceUserId && (shouldAttachPlayer1 || shouldAttachPlayer2)
            ? [safeTargetUserId]
            : []),
        ].filter((id) => typeof id === 'string' && id.trim() && id !== 'guest'),
      ),
    );
    if (!safeSourceUserId && !shouldAttachPlayer1 && !shouldAttachPlayer2) {
      return;
    }
    const updateData: Record<string, unknown> = {
      player1Id: nextPlayer1Id,
      player2Id: nextPlayer2Id,
      playerIds: nextPlayerIds,
    };
    if ((data.player1Id === safeSourceUserId || shouldAttachPlayer1) && targetDisplayName) {
      updateData.player1Name = targetDisplayName;
    }
    if ((data.player2Id === safeSourceUserId || shouldAttachPlayer2) && targetDisplayName) {
      updateData.player2Name = targetDisplayName;
    }
    if (shouldAttachPlayer2) {
      updateData.player2IsGuest = false;
    }
    nextPlayerIds.forEach((id) => linkedDivisionPlayerIds.add(id));
    batch.update(matchDoc.ref, updateData);
    updatedMatches += 1;
    writesInBatch += 1;
    if (writesInBatch >= maxWritesPerBatch) {
      commitAndRotate();
    }
  });

  const divisionPlayerIdUpdate = safeSourceUserId
    ? (!sourceIsPrivileged
        ? { playerIds: FieldValue.arrayRemove(safeSourceUserId) }
        : {})
    : {
        playerIds: FieldValue.arrayUnion(
          ...Array.from(linkedDivisionPlayerIds),
        ),
      };

  batch.set(
    db.collection('divisions').doc(safeDivisionId),
    {
      ...divisionPlayerIdUpdate,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
  const targetData = targetSnap.data();
  batch.set(
    db.collection('users').doc(safeTargetUserId),
    {
      ...(mayAdoptActiveDivision(targetData, safeDivisionId) ? { divisionId: safeDivisionId } : {}),
      ...(safeTargetEmail && isPlaceholderAccount(targetData) ? { email: safeTargetEmail } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
  if (safeSourceUserId) {
    batch.set(
      db.collection('users').doc(safeSourceUserId),
      {
        ...(sourceIsPrivileged
          ? {}
          : {
              mergedIntoUserId: safeTargetUserId,
              divisionId: FieldValue.delete(),
            }),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  }
  writesInBatch += safeSourceUserId ? 3 : 2;
  if (writesInBatch > 0) {
    commitAndRotate();
  }

  await Promise.all(commits);
  // A whole-account merge also hands over the source's playoff seats, or a
  // bracket that seeded the source would refuse the target's wins and stall.
  // A merge of chosen matches only leaves brackets alone.
  if (safeSourceUserId && !(onlyMatchIds && onlyMatchIds.size > 0)) {
    await transferPlaceholderPlayoffSeats(db, {
      divisionId: safeDivisionId,
      placeholderId: safeSourceUserId,
      targetId: safeTargetUserId,
      targetDisplayName: typeof targetDisplayName === 'string' ? targetDisplayName : undefined,
    });
  }
  await addUserToDivisionChannel(db, safeDivisionId, safeTargetUserId);
  if (updatedMatches > 0) {
    await recalculateRankings(safeDivisionId);
  }

  return { success: true, updatedMatches };
});

export const updateDivisionPlayerEmail = onCall(callableOptions, async (request) => {
  assertVerifiedEmail(request.auth);
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in to manage players.');
  }
  const { divisionId, userId, email, phone } = (request.data ?? {}) as UpdateDivisionPlayerEmailInput;
  const safeDivisionId = divisionId?.trim();
  const safeUserId = userId?.trim();
  const safeEmail = typeof email === 'string' ? normalizeEmail(email) : '';
  const safePhone = typeof phone === 'string' ? phone.trim() : undefined;
  if (!safeDivisionId || !safeUserId || !safeEmail) {
    throw new HttpsError('invalid-argument', 'Division, user, and email are required.');
  }

  const db = getFirestore();
  const divisionSnap = await requireDivisionLeaderOrAdmin(db, request.auth.uid, safeDivisionId);
  const divisionData = divisionSnap.data() ?? {};
  const playerIds = (divisionData.playerIds ?? []) as string[];
  const leaderIds = (divisionData.leaderIds ?? []) as string[];
  const userSnap = await db.collection('users').doc(safeUserId).get();
  const userData = userSnap.data();
  const userDivisionId = userData?.divisionId;
  const isDivisionMember =
    playerIds.includes(safeUserId) ||
    leaderIds.includes(safeUserId) ||
    userDivisionId === safeDivisionId;
  if (!isDivisionMember) {
    throw new HttpsError('failed-precondition', 'User is not a member of this division.');
  }
  // A registered account's email mirrors the address it signs in with, and
  // leader-side lookups match on it, so only placeholders have theirs edited
  // here. Registered players change their own contact details.
  if (!isPlaceholderAccount(userData)) {
    throw new HttpsError(
      'failed-precondition',
      'This player has their own account. They can update their contact details from their profile.',
    );
  }

  const batch = db.batch();
  batch.set(
    db.collection('users').doc(safeUserId),
    {
      email: safeEmail,
      ...(safePhone !== undefined ? { phone: safePhone } : {}),
      ...(mayAdoptActiveDivision(userData, safeDivisionId) ? { divisionId: safeDivisionId } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
  if (!playerIds.includes(safeUserId) && leaderIds.includes(safeUserId)) {
    batch.set(
      db.collection('divisions').doc(safeDivisionId),
      { playerIds: FieldValue.arrayUnion(safeUserId), updatedAt: FieldValue.serverTimestamp() },
      { merge: true },
    );
  }
  await batch.commit();
  return { success: true };
});

type UpsertDivisionLevelInput = {
  divisionId?: string;
  levelId?: string;
  seasonId?: string;
  year?: number;
  seasonHalf?: string;
  name?: string;
  skillLevel?: string;
  matchType?: string;
  description?: string;
  rankingsEnabled?: boolean;
  active?: boolean;
  sortOrder?: number;
};

type ExportDivisionCsvInput = {
  divisionId?: string;
  exportType?: 'matches' | 'rankings' | 'doublesRankings';
  seasonId?: string;
  divisionLevelId?: string;
};

type ExportedMatch = Record<string, unknown> & {
  id: string;
  seasonId?: string;
  divisionLevelId?: string;
  matchType?: string;
  status?: string;
  side1?: { displayName?: string };
  side2?: { displayName?: string };
  player1Name?: string;
  player2Name?: string;
  player1Id?: string;
  player2Id?: string;
  winner?: string;
  isDivisionMatch?: boolean;
  scheduledAt?: number;
  completedAt?: number;
  createdAt?: number;
};

type ExportedRanking = Record<string, unknown> & {
  id: string;
  rank?: number;
  userId?: string;
  displayName?: string;
  season?: string;
  seasonId?: string;
  divisionLevelId?: string;
  matchType?: string;
  matchesPlayed?: number;
  matchesWon?: number;
  matchesLost?: number;
  setsWon?: number;
  setsLost?: number;
  gamesWon?: number;
  gamesLost?: number;
  gameDifferential?: number;
  updatedAt?: number;
};

type ExportedDoublesRanking = Record<string, unknown> & {
  id: string;
  rank?: number;
  teamId?: string;
  playerIds?: string[];
  displayName?: string;
  season?: string;
  seasonId?: string;
  divisionLevelId?: string;
  matchesPlayed?: number;
  matchesWon?: number;
  matchesLost?: number;
  setsWon?: number;
  setsLost?: number;
  gamesWon?: number;
  gamesLost?: number;
  gameDifferential?: number;
  updatedAt?: number;
};

function timestampToDate(value: unknown): Date | undefined {
  if (typeof value === 'number' && !Number.isNaN(value)) {
    return new Date(value);
  }
  if (value instanceof Timestamp) {
    return value.toDate();
  }
  if (value && typeof value === 'object' && 'toDate' in value) {
    const { toDate } = value as { toDate?: unknown };
    if (typeof toDate === 'function') {
      const date = toDate.call(value);
      if (date instanceof Date) return date;
    }
  }
  return undefined;
}

function timestampToIso(value: unknown): string {
  const date = timestampToDate(value);
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : '';
}

function timestampToMillis(value: unknown): number {
  return timestampToDate(value)?.getTime() ?? 0;
}

function validateCompletedExportedMatch(
  doc: FirebaseFirestore.QueryDocumentSnapshot,
): ExportedMatch | undefined {
  const data = doc.data();
  if (data.status !== 'completed' || !timestampToIso(data.completedAt)) {
    return undefined;
  }
  return { id: doc.id, ...data } as ExportedMatch;
}


export const upsertDivisionLevel = onCall(callableOptions, async (request) => {
  assertVerifiedEmail(request.auth);
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in to manage division levels.');
  }

  const input = (request.data ?? {}) as UpsertDivisionLevelInput;
  const divisionId = input.divisionId?.trim();
  const name = input.name?.trim();
  const seasonId = input.seasonId?.trim();
  const year = input.year;
  const seasonHalf = input.seasonHalf;
  const skillLevel = input.skillLevel;
  const matchType = input.matchType;

  if (!divisionId || !name || !seasonId || typeof year !== 'number') {
    throw new HttpsError('invalid-argument', 'Division, season, year, and level name are required.');
  }
  if (seasonHalf !== 'spring' && seasonHalf !== 'fall') {
    throw new HttpsError('invalid-argument', 'Season must be Spring or Fall.');
  }
  if (!['beginner', 'intermediate', 'advanced', 'open'].includes(String(skillLevel))) {
    throw new HttpsError('invalid-argument', 'Choose a supported skill level.');
  }
  if (matchType !== 'singles' && matchType !== 'doubles') {
    throw new HttpsError('invalid-argument', 'Choose singles or doubles.');
  }

  const db = getFirestore();
  await requireDivisionLeaderOrAdmin(db, request.auth.uid, divisionId);
  const now = Date.now();
  const levelRef = input.levelId?.trim()
    ? db.collection('divisions').doc(divisionId).collection('levels').doc(input.levelId.trim())
    : db.collection('divisions').doc(divisionId).collection('levels').doc();

  const levelSnap = await levelRef.get();
  await levelRef.set(
    {
      id: levelRef.id,
      divisionId,
      seasonId,
      year,
      seasonHalf,
      name,
      skillLevel,
      matchType,
      ...(input.description?.trim() ? { description: input.description.trim() } : { description: '' }),
      rankingsEnabled: input.rankingsEnabled ?? true,
      active: input.active ?? true,
      sortOrder: typeof input.sortOrder === 'number' ? input.sortOrder : 100,
      ...(!levelSnap.exists ? { createdAt: now } : {}),
      updatedAt: now,
    },
    { merge: true },
  );
  await db.collection('divisions').doc(divisionId).set({ updatedAt: FieldValue.serverTimestamp() }, { merge: true });

  return { levelId: levelRef.id };
});


export const upsertDivisionMembership = onCall(callableOptions, async (request) => {
  assertVerifiedEmail(request.auth);
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in to manage division memberships.');
  }

  const { divisionId, seasonId, divisionLevelId, userId, name, email, phone, sendInvite, role, status } =
    (request.data ?? {}) as UpsertDivisionMembershipInput;
  const safeDivisionId = divisionId?.trim();
  const safeSeasonId = seasonId?.trim();
  const safeLevelId = divisionLevelId?.trim();
  const safeUserId = userId?.trim();
  const safeName = name?.trim();
  const safeEmail = email ? normalizeEmail(email) : '';
  const safePhone = phone?.trim();
  if (!safeDivisionId || !safeSeasonId || !safeLevelId || (!safeUserId && !safeName && !safeEmail)) {
    throw new HttpsError('invalid-argument', 'Division, season, level, and player are required.');
  }

  const db = getFirestore();
  const divisionSnap = await requireDivisionLeaderOrAdmin(db, request.auth.uid, safeDivisionId);
  await assertDivisionLevel(db, safeDivisionId, safeSeasonId, safeLevelId);

  let targetUserId = safeUserId;
  let targetUserData: FirebaseFirestore.DocumentData | undefined;
  let createdPlaceholder = false;
  let displayName = safeName || safeEmail || 'Player';
  let targetEmail = safeEmail;
  let targetPhone = safePhone;
  let source: 'registered_user' | 'placeholder' = 'registered_user';
  const safeMembershipRole = role === 'division_leader' ? 'division_leader' : 'player';
  const safeMembershipStatus = status === 'waitlisted' ? 'waitlisted' : 'active';

  if (targetUserId) {
    const userSnap = await db.collection('users').doc(targetUserId).get();
    if (!userSnap.exists) throw new HttpsError('not-found', 'Player not found.');
    const data = userSnap.data() ?? {};
    if (!mayRosterAccount(divisionSnap.callerIsAdmin, divisionSnap.data(), safeDivisionId, targetUserId, data)) {
      throw new HttpsError(
        'failed-precondition',
        'That player hasn\'t joined this division. Send them an invite instead.',
      );
    }
    targetUserData = data;
    displayName = (typeof data.displayName === 'string' && data.displayName.trim()) || displayName;
    targetEmail = safeEmail || (typeof data.email === 'string' ? data.email : '');
    targetPhone = safePhone || (typeof data.phone === 'string' ? data.phone : undefined);
  } else if (safeEmail) {
    // As in addDivisionMemberPlaceholder: a registered account that hasn't joined gets a
    // placeholder, exactly like an address nobody has signed up with.
    const existing = await findRosterTargetByEmail(db, {
      callerIsAdmin: divisionSnap.callerIsAdmin,
      divisionData: divisionSnap.data(),
      divisionId: safeDivisionId,
      email: safeEmail,
    });
    if (existing) {
      targetUserId = existing.id;
      const data = existing.data();
      targetUserData = data;
      displayName = (typeof data.displayName === 'string' && data.displayName.trim()) || displayName;
      targetPhone = safePhone || (typeof data.phone === 'string' ? data.phone : undefined);
    }
  }

  if (!targetUserId && safeName) {
    const sameDivision = await db.collection('users').where('divisionId', '==', safeDivisionId).get();
    const exactNameMatch = sameDivision.docs.find((doc) => isSameNamePlayer(doc.data(), safeName, safeEmail));
    if (exactNameMatch) {
      targetUserId = exactNameMatch.id;
      const data = exactNameMatch.data();
      targetUserData = data;
      displayName = data.displayName ?? displayName;
      targetEmail = safeEmail || (typeof data.email === 'string' ? data.email : '');
      targetPhone = safePhone || (typeof data.phone === 'string' ? data.phone : undefined);
    }
  }

  if (!targetUserId) {
    const now = Date.now();
    const placeholderRef = db.collection('users').doc();
    targetUserId = placeholderRef.id;
    createdPlaceholder = true;
    source = 'placeholder';
    await placeholderRef.set({
      id: targetUserId,
      displayName,
      email: targetEmail,
      ...(targetPhone ? { phone: targetPhone } : { phone: null }),
      avatarUrl: null,
      contactPreferences: { allowEmail: true, allowSMS: false, allowInApp: true },
      divisionId: safeDivisionId,
      role: 'player',
      fcmTokens: [],
      tipsEnabled: true,
      isRegistered: false,
      inviteStatus: sendInvite && targetEmail ? 'invite_sent' : 'none',
      invitedAt: sendInvite && targetEmail ? now : null,
      invitedBy: sendInvite && targetEmail ? request.auth.uid : null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }

  // `upsertMembershipDocument` archives the player's other live membership of this level's
  // match type for the season itself, so every write path (placeholder add, backfill, this
  // callable) gets the same guarantee.
  const membershipId = await upsertMembershipDocument(db, {
    divisionId: safeDivisionId,
    seasonId: safeSeasonId,
    divisionLevelId: safeLevelId,
    userId: targetUserId,
    displayName,
    email: targetEmail,
    phone: targetPhone,
    assignedBy: request.auth.uid,
    source,
    role: safeMembershipRole,
    status: safeMembershipStatus,
  });

  // A freshly created placeholder already carries these fields. An existing
  // placeholder may have its contact details filled in; a registered account
  // keeps its own, and is only made active here if it has no other division.
  const editsContact = !createdPlaceholder && isPlaceholderAccount(targetUserData);
  const adoptsDivision = !createdPlaceholder && mayAdoptActiveDivision(targetUserData, safeDivisionId);
  await Promise.all([
    db.collection('divisions').doc(safeDivisionId).set(
      { playerIds: FieldValue.arrayUnion(targetUserId), updatedAt: FieldValue.serverTimestamp() },
      { merge: true },
    ),
    editsContact || adoptsDivision
      ? db.collection('users').doc(targetUserId).set(
          {
            ...(editsContact && targetEmail ? { email: targetEmail } : {}),
            ...(editsContact && targetPhone ? { phone: targetPhone } : {}),
            ...(adoptsDivision ? { divisionId: safeDivisionId } : {}),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        )
      : Promise.resolve(),
    addUserToDivisionChannel(db, safeDivisionId, targetUserId!),
  ]);

  return { membershipId, userId: targetUserId, createdPlaceholder };
});


/**
 * Archives a player's active season memberships instead of deleting them, mirroring the
 * archive pass `upsertDivisionMembership` already runs when a player moves between levels.
 * Keeping the document (with `status: 'removed'`) preserves the audit trail and leaves any
 * historical match/ranking record that references the membership resolvable.
 */
export const removeDivisionMembership = onCall(callableOptions, async (request) => {
  assertVerifiedEmail(request.auth);
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in to manage division memberships.');
  }

  const { divisionId, seasonId, userId, divisionLevelId } =
    (request.data ?? {}) as RemoveDivisionMembershipInput;
  const safeDivisionId = divisionId?.trim();
  const safeSeasonId = seasonId?.trim();
  const safeUserId = userId?.trim();
  const safeLevelId = divisionLevelId?.trim();
  if (!safeDivisionId || !safeSeasonId || !safeUserId) {
    throw new HttpsError('invalid-argument', 'Division, season, and player are required.');
  }

  const db = getFirestore();
  await requireDivisionLeaderOrAdmin(db, request.auth.uid, safeDivisionId);

  const membershipCol = db.collection('divisions').doc(safeDivisionId).collection('memberships');
  // Waitlisted memberships are on the roster too: filtering to `active` alone left them
  // stranded, holding a division level that no remove action could ever clear.
  const rosteredMemberships = await membershipCol
    .where('userId', '==', safeUserId)
    .where('seasonId', '==', safeSeasonId)
    .where('status', 'in', [...ROSTERED_MEMBERSHIP_STATUSES])
    .get();

  const targets = safeLevelId
    ? rosteredMemberships.docs.filter((docSnap) => docSnap.data()?.divisionLevelId === safeLevelId)
    : rosteredMemberships.docs;

  if (targets.length === 0) {
    // A player whose memberships were archived by an earlier call that then
    // failed while detaching would otherwise stay in playerIds and the
    // division chat for good, since every retry ends here. Repeat the
    // (idempotent) detach for them; a player who was never removed through
    // this flow is left alone.
    const [remaining, previouslyRemoved] = await Promise.all([
      membershipCol
        .where('userId', '==', safeUserId)
        .where('status', 'in', [...ROSTERED_MEMBERSHIP_STATUSES])
        .limit(1)
        .get(),
      membershipCol
        .where('userId', '==', safeUserId)
        .where('status', '==', 'removed')
        .limit(1)
        .get(),
    ]);
    if (remaining.empty && !previouslyRemoved.empty) {
      await detachPlayerFromDivision(db, safeDivisionId, safeUserId);
    }
    return { removed: 0, detachedFromDivision: false };
  }

  const batch = db.batch();
  targets.forEach((docSnap) => {
    batch.set(
      docSnap.ref,
      {
        status: 'removed',
        // `assignedBy` records who put the player on this level; overwriting it with the
        // remover destroyed the audit trail this archive is kept for. Track the removal
        // separately instead.
        removedBy: request.auth!.uid,
        removedAt: FieldValue.serverTimestamp(),
        emailSnapshot: FieldValue.delete(),
        phoneSnapshot: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  });
  await batch.commit();

  // A player with no live membership left in any season of this division is no longer in it.
  // Without detaching them, `divisions.playerIds` and `users/{uid}.divisionId` both keep
  // pointing here and the admin roster re-renders them immediately as an unassigned row.
  const remaining = await membershipCol
    .where('userId', '==', safeUserId)
    .where('status', 'in', [...ROSTERED_MEMBERSHIP_STATUSES])
    .limit(1)
    .get();

  let detachedFromDivision = false;
  if (remaining.empty) {
    await detachPlayerFromDivision(db, safeDivisionId, safeUserId);
    detachedFromDivision = true;
  }

  return { removed: targets.length, detachedFromDivision };
});

/**
 * Another division whose roster still holds the account, for its new active division:
 * one it leads first, then one it plays in. A leader of `divisionId` itself stays there,
 * since leading keeps them in it. Undefined when there is none.
 */
async function otherRosteredDivision(
  db: FirebaseFirestore.Firestore,
  divisionId: string,
  userId: string,
): Promise<string | undefined> {
  const [leading, playing] = await Promise.all([
    db.collection('divisions').where('leaderIds', 'array-contains', userId).get(),
    db.collection('divisions').where('playerIds', 'array-contains', userId).get(),
  ]);
  if (leading.docs.some((doc) => doc.id === divisionId)) return divisionId;
  return [...leading.docs, ...playing.docs]
    .map((doc) => doc.id)
    .find((id) => id !== divisionId);
}

// Every step is idempotent, so a failed call can be repeated safely.
async function detachPlayerFromDivision(
  db: FirebaseFirestore.Firestore,
  divisionId: string,
  userId: string,
) {
  const userRef = db.collection('users').doc(userId);
  const userSnap = await userRef.get();
  // Only move the pointer if it still names this division; a player already moved
  // elsewhere keeps theirs. A player still on another division's roster moves to it
  // rather than to no division at all, which sent them back to onboarding on mobile.
  const pointsHere = userSnap.exists && userSnap.data()?.divisionId === divisionId;
  const nextDivisionId = pointsHere ? await otherRosteredDivision(db, divisionId, userId) : undefined;
  await Promise.all([
    db.collection('divisions').doc(divisionId).set(
      {
        playerIds: FieldValue.arrayRemove(userId),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    ),
    pointsHere
      ? userRef.set(
          { divisionId: nextDivisionId ?? null, updatedAt: FieldValue.serverTimestamp() },
          { merge: true },
        )
      : Promise.resolve(),
    pointsHere
      ? db.collection('profiles').doc(userId).set(
          { divisionId: nextDivisionId ?? null, updatedAt: FieldValue.serverTimestamp() },
          { merge: true },
        )
      : Promise.resolve(),
    removeUserFromDivisionChannel(db, divisionId, userId),
    // Off every roster of the division, so its leaders no longer need the contact details.
    memberContactRef(db, divisionId, userId).delete(),
  ]);
}


export const backfillDivisionSeasonLevel = onCall(callableOptions, async (request) => {
  assertVerifiedEmail(request.auth);
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in to backfill division data.');
  }

  const { divisionId, seasonId, divisionLevelId, matchType, overwriteExisting } =
    (request.data ?? {}) as BackfillDivisionSeasonLevelInput;
  const safeDivisionId = divisionId?.trim();
  const safeSeasonId = seasonId?.trim();
  const safeDivisionLevelId = divisionLevelId?.trim();
  const safeMatchType = matchType === 'singles' || matchType === 'doubles' ? matchType : undefined;
  if (!safeDivisionId || !safeSeasonId || !safeDivisionLevelId) {
    throw new HttpsError('invalid-argument', 'Division, season, and division level are required.');
  }

  const db = getFirestore();
  const divisionSnap = await requireDivisionLeaderOrAdmin(db, request.auth.uid, safeDivisionId);
  const level = await assertDivisionLevel(db, safeDivisionId, safeSeasonId, safeDivisionLevelId);
  const effectiveMatchType = safeMatchType ?? (level?.matchType === 'singles' || level?.matchType === 'doubles' ? level.matchType : undefined);

  const divisionData = divisionSnap.data() ?? {};
  const rosterByName = new Map<string, { userId: string; displayName: string; email?: string; phone?: string }>();
  const rosterUserIds = new Set<string>();
  const divisionPlayerIds = Array.isArray(divisionData.playerIds)
    ? divisionData.playerIds.filter((id: unknown): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];
  divisionPlayerIds.forEach((id) => rosterUserIds.add(id));

  const rosterSnaps = await Promise.all([
    ...divisionPlayerIds.map((id) => db.collection('users').doc(id).get()),
    ...(await db.collection('users').where('divisionId', '==', safeDivisionId).get()).docs,
  ]);
  const userSnapById = new Map<string, FirebaseFirestore.DocumentSnapshot>();
  rosterSnaps.forEach((userSnap) => {
    rosterUserIds.add(userSnap.id);
    userSnapById.set(userSnap.id, userSnap);
    addRosterUserToLookup(rosterByName, userSnap.id, userSnap.data());
  });

  const snap = await db.collection('matches').where('divisionId', '==', safeDivisionId).get();
  const matchUpdates = snap.docs
    .map((doc) => {
      const data = doc.data();
      const seasonLevelUpdate = overwriteExisting || !data.seasonId || !data.divisionLevelId
        ? {
            seasonId: safeSeasonId,
            divisionLevelId: safeDivisionLevelId,
            ...(effectiveMatchType ? { matchType: effectiveMatchType } : {}),
          }
        : {};
      const { updateData: identityUpdate, linkedUserIds } = matchUpdateForRosterLookup(data, rosterByName);
      linkedUserIds.forEach((id) => rosterUserIds.add(id));
      const updateData = { ...seasonLevelUpdate, ...identityUpdate };
      return Object.keys(updateData).length > 0 ? { ref: doc.ref, updateData } : null;
    })
    .filter((item): item is { ref: FirebaseFirestore.DocumentReference; updateData: Record<string, unknown> } => item !== null);

  let updatedMatches = 0;
  for (let i = 0; i < matchUpdates.length; i += 400) {
    const batch = db.batch();
    matchUpdates.slice(i, i + 400).forEach(({ ref, updateData }) => {
      batch.update(ref, updateData);
      updatedMatches += 1;
    });
    await batch.commit();
  }

  const missingUserIds = [...rosterUserIds].filter((id) => !userSnapById.has(id));
  const missingUserSnaps = await Promise.all(missingUserIds.map((id) => db.collection('users').doc(id).get()));
  missingUserSnaps.forEach((userSnap) => userSnapById.set(userSnap.id, userSnap));

  let membershipsUpserted = 0;
  for (const userSnap of userSnapById.values()) {
    const user = userSnap.data() ?? {};
    await upsertMembershipDocument(db, {
      divisionId: safeDivisionId,
      seasonId: safeSeasonId,
      divisionLevelId: safeDivisionLevelId,
      userId: userSnap.id,
      displayName: (typeof user.displayName === 'string' && user.displayName) || userSnap.id,
      email: typeof user.email === 'string' ? user.email : undefined,
      phone: typeof user.phone === 'string' ? user.phone : undefined,
      assignedBy: request.auth.uid,
      source: 'migration',
      role: 'player',
    });
    membershipsUpserted += 1;
  }

  if (updatedMatches > 0 || membershipsUpserted > 0) {
    await recalculateRankings(safeDivisionId, { normalizeMatches: true });
  }

  return { success: true, updatedMatches, membershipsUpserted };
});

/**
 * Creates missing profiles/{uid} docs for a division's current leaders/players.
 * Some legacy write paths (accepting an invite, being added by email while
 * already registered) updated users/{uid} and the division roster without
 * ever creating the public profile doc; this repairs those accounts.
 */
export const backfillMissingProfiles = onCall(callableOptions, async (request) => {
  assertVerifiedEmail(request.auth);
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in to backfill profiles.');
  }

  const { divisionId } = (request.data ?? {}) as BackfillMissingProfilesInput;
  const safeDivisionId = divisionId?.trim();
  if (!safeDivisionId) {
    throw new HttpsError('invalid-argument', 'Division is required.');
  }

  const db = getFirestore();
  const divisionSnap = await requireDivisionLeaderOrAdmin(db, request.auth.uid, safeDivisionId);
  const divisionData = divisionSnap.data() ?? {};

  const memberIds = new Set<string>();
  [
    ...(Array.isArray(divisionData.playerIds) ? divisionData.playerIds : []),
    ...(Array.isArray(divisionData.leaderIds) ? divisionData.leaderIds : []),
  ].forEach((id: unknown) => {
    if (typeof id === 'string' && id.trim()) memberIds.add(id);
  });

  const profileSnaps = await Promise.all(
    [...memberIds].map((id) => db.collection('profiles').doc(id).get()),
  );
  const missingIds = profileSnaps.filter((snap) => !snap.exists).map((snap) => snap.id);
  if (missingIds.length === 0) {
    return { success: true, backfilled: 0, skipped: 0 };
  }

  const userSnaps = await Promise.all(missingIds.map((id) => db.collection('users').doc(id).get()));

  let backfilled = 0;
  for (let i = 0; i < userSnaps.length; i += 400) {
    const batch = db.batch();
    userSnaps.slice(i, i + 400).forEach((userSnap) => {
      if (!userSnap.exists) return;
      const user = userSnap.data() ?? {};
      batch.set(
        db.collection('profiles').doc(userSnap.id),
        publicProfileUpdate({
          id: userSnap.id,
          displayName: user.displayName,
          avatarUrl: user.avatarUrl,
          divisionId: typeof user.divisionId === 'string' ? user.divisionId : safeDivisionId,
          role: user.role,
          tutorialDone: user.tutorialDone,
        }),
        { merge: true },
      );
      backfilled += 1;
    });
    await batch.commit();
  }

  return { success: true, backfilled, skipped: missingIds.length - backfilled };
});

export const exportDivisionCsv = onCall(callableOptions, async (request) => {
  assertVerifiedEmail(request.auth);
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in to export division data.');
  }

  const { divisionId, exportType, seasonId, divisionLevelId } = (request.data ?? {}) as ExportDivisionCsvInput;
  const safeDivisionId = divisionId?.trim();
  if (
    !safeDivisionId ||
    (exportType !== 'matches' && exportType !== 'rankings' && exportType !== 'doublesRankings')
  ) {
    throw new HttpsError('invalid-argument', 'Division and export type are required.');
  }

  const db = getFirestore();
  await requireDivisionLeaderOrAdmin(db, request.auth.uid, safeDivisionId);

  const safeSeasonId = seasonId?.trim();
  const safeDivisionLevelId = divisionLevelId?.trim();

  if (exportType === 'matches') {
    let matchesQuery: FirebaseFirestore.Query = db
      .collection('matches')
      .where('divisionId', '==', safeDivisionId);
    if (safeSeasonId) {
      matchesQuery = matchesQuery.where('seasonId', '==', safeSeasonId);
    }
    if (safeDivisionLevelId) {
      matchesQuery = matchesQuery.where('divisionLevelId', '==', safeDivisionLevelId);
    }

    const snap = await matchesQuery.get();
    const matches = snap.docs
      .map(validateCompletedExportedMatch)
      .filter((match): match is ExportedMatch => match !== undefined)
      .sort((a, b) => timestampToMillis(b.completedAt) - timestampToMillis(a.completedAt));
    const rows = [
      ['match_id', 'season_id', 'division_level_id', 'match_type', 'status', 'player_or_side_1', 'player_or_side_2', 'winner', 'is_division_match', 'scheduled_at', 'completed_at', 'created_at'],
      ...matches.map((match) => [
        match.id,
        match.seasonId ?? '',
        match.divisionLevelId ?? '',
        match.matchType ?? '',
        match.status ?? '',
        match.side1?.displayName ?? match.player1Name ?? match.player1Id ?? '',
        match.side2?.displayName ?? match.player2Name ?? match.player2Id ?? '',
        match.winner ?? '',
        match.isDivisionMatch ?? false,
        timestampToIso(match.scheduledAt),
        timestampToIso(match.completedAt),
        timestampToIso(match.createdAt),
      ]),
    ];
    return {
      filename: `matches-${safeDivisionId}${safeSeasonId ? `-${safeSeasonId}` : ''}.csv`,
      contentType: 'text/csv' as const,
      csv: toCsv(rows),
      rowCount: matches.length,
    };
  }

  const rankingDocsById = new Map<string, ExportedRanking>();
  const collectRankings = async (rankingsQuery: FirebaseFirestore.Query) => {
    const snap = await rankingsQuery.get();
    snap.docs.forEach((doc) => {
      rankingDocsById.set(doc.id, { id: doc.id, ...doc.data() } as ExportedRanking);
    });
  };

  if (exportType === 'doublesRankings') {
    let teamQuery: FirebaseFirestore.Query = db
      .collection('divisions')
      .doc(safeDivisionId)
      .collection('doublesRankings');
    if (safeSeasonId) {
      teamQuery = teamQuery.where('seasonId', '==', safeSeasonId);
    }
    if (safeDivisionLevelId) {
      teamQuery = teamQuery.where('divisionLevelId', '==', safeDivisionLevelId);
    }
    const teamSnap = await teamQuery.get();
    const teams = teamSnap.docs
      .map((doc) => ({ id: doc.id, ...doc.data() } as ExportedDoublesRanking))
      .sort((a, b) => (a.rank ?? 999999) - (b.rank ?? 999999));

    const teamRows = [
      ['rank', 'team_id', 'display_name', 'player_ids', 'season', 'season_id', 'division_level_id', 'played', 'won', 'lost', 'sets_won', 'sets_lost', 'games_won', 'games_lost', 'game_differential', 'updated_at'],
      ...teams.map((team) => [
        team.rank ?? '',
        team.teamId ?? team.id,
        team.displayName ?? '',
        Array.isArray(team.playerIds) ? team.playerIds.join(' ') : '',
        team.season ?? '',
        team.seasonId ?? '',
        team.divisionLevelId ?? '',
        team.matchesPlayed ?? 0,
        team.matchesWon ?? 0,
        team.matchesLost ?? 0,
        team.setsWon ?? 0,
        team.setsLost ?? 0,
        team.gamesWon ?? 0,
        team.gamesLost ?? 0,
        team.gameDifferential ?? 0,
        timestampToIso(team.updatedAt),
      ]),
    ];
    return {
      filename: `doubles-rankings-${safeDivisionId}${safeSeasonId ? `-${safeSeasonId}` : ''}.csv`,
      contentType: 'text/csv' as const,
      csv: toCsv(teamRows),
      rowCount: teams.length,
    };
  }

  let rankingsQuery: FirebaseFirestore.Query = db
    .collection('divisions')
    .doc(safeDivisionId)
    .collection('rankings');
  if (safeSeasonId) {
    rankingsQuery = rankingsQuery.where('seasonId', '==', safeSeasonId);
  }
  if (safeDivisionLevelId) {
    rankingsQuery = rankingsQuery.where('divisionLevelId', '==', safeDivisionLevelId);
  }
  await collectRankings(rankingsQuery);

  if (safeSeasonId) {
    let legacyRankingsQuery: FirebaseFirestore.Query = db
      .collection('divisions')
      .doc(safeDivisionId)
      .collection('rankings')
      .where('season', '==', safeSeasonId);
    if (safeDivisionLevelId) {
      legacyRankingsQuery = legacyRankingsQuery.where('divisionLevelId', '==', safeDivisionLevelId);
    }
    await collectRankings(legacyRankingsQuery);
  }

  const rankings = [...rankingDocsById.values()]
    .sort((a, b) => (a.rank ?? 999999) - (b.rank ?? 999999));
  const rows = [
    ['rank', 'user_id', 'display_name', 'season', 'season_id', 'division_level_id', 'match_type', 'played', 'won', 'lost', 'sets_won', 'sets_lost', 'games_won', 'games_lost', 'game_differential', 'updated_at'],
    ...rankings.map((ranking) => [
      ranking.rank ?? '',
      ranking.userId ?? ranking.id,
      ranking.displayName ?? '',
      ranking.season ?? '',
      ranking.seasonId ?? '',
      ranking.divisionLevelId ?? '',
      ranking.matchType ?? '',
      ranking.matchesPlayed ?? 0,
      ranking.matchesWon ?? 0,
      ranking.matchesLost ?? 0,
      ranking.setsWon ?? 0,
      ranking.setsLost ?? 0,
      ranking.gamesWon ?? 0,
      ranking.gamesLost ?? 0,
      ranking.gameDifferential ?? 0,
      timestampToIso(ranking.updatedAt),
    ]),
  ];
  return {
    filename: `rankings-${safeDivisionId}${safeSeasonId ? `-${safeSeasonId}` : ''}.csv`,
    contentType: 'text/csv' as const,
    csv: toCsv(rows),
    rowCount: rankings.length,
  };
});
