import { useState, useEffect } from 'react';
import {
  onSnapshot,
  updateDoc,
  addDoc,
  deleteField,
  deleteDoc,
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import {
  matchDoc,
  matchesCol,
  liveMatchesQuery,
  playerMatchesQuery,
  reportsAwaitingResolutionQuery,
  appealsAwaitingDecisionQuery,
} from '../collections';
import { functions } from '../config';
import type {
  Match,
  TipTrigger,
  LiveScore,
  RecordedSetInput,
} from '@tennis/shared';
import {
  DEFAULT_FORMAT as defaultFormat,
  buildRecordedMatchScore,
  createInitialScore,
  EMPTY_STATS,
} from '@tennis/shared';

export function useMatch(matchId: string | null) {
  const [match, setMatch] = useState<Match | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    if (!matchId) {
      setMatch(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    const unsub = onSnapshot(
      matchDoc(matchId),
      (snap) => {
        setMatch(snap.exists() ? (snap.data() as Match) : null);
        setError(null);
        setLoading(false);
      },
      (err) => {
        setMatch(null);
        setError(err);
        setLoading(false);
      },
    );
    return unsub;
  }, [matchId]);

  return { match, loading, error };
}

/**
 * A player's own matches, newest first. Changing `reloadKey` resubscribes,
 * which is how a page offers "Try again" after `error` is set.
 */
export function usePlayerMatches(uid: string | null, reloadKey = 0) {
  const [matches, setMatches] = useState<Match[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    if (!uid) {
      setMatches([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    return onSnapshot(
      playerMatchesQuery(uid),
      (snap) => {
        setMatches(snap.docs.map((d) => ({ ...(d.data() as Omit<Match, 'id'>), id: d.id })));
        setLoading(false);
      },
      (err) => {
        setError(err);
        setLoading(false);
      },
    );
  }, [uid, reloadKey]);

  return { matches, loading, error };
}

export async function createMatch(params: {
  player1Id: string;
  player2Id: string;
  player1Name?: string;
  player2Name?: string;
  player2IsGuest?: boolean;
  divisionId: string;
  seasonId?: string;
  divisionLevelId?: string;
  matchType?: Match['matchType'];
  createdBy: string;
  scheduledAt?: number;
  isDivisionMatch?: boolean;
}): Promise<string> {
  const {
    player1Id,
    player2Id,
    player1Name,
    player2Name,
    player2IsGuest,
    divisionId,
    seasonId,
    divisionLevelId,
    matchType,
    createdBy,
    scheduledAt,
    isDivisionMatch,
  } = params;
  const isGuest = player2IsGuest ?? false;

  const matchData: Omit<Match, 'id'> = {
    divisionId,
    ...(seasonId && { seasonId }),
    ...(divisionLevelId && { divisionLevelId }),
    ...(matchType && { matchType }),
    player1Id,
    player2Id,
    ...(player1Name && { player1Name }),
    ...(player2Name && { player2Name }),
    player2IsGuest: isGuest,
    playerIds: isGuest ? [player1Id] : [player1Id, player2Id],
    format: defaultFormat,
    status: 'scheduled',
    liveScore: createInitialScore(defaultFormat),
    stats: { player1: { ...EMPTY_STATS }, player2: { ...EMPTY_STATS } },
    advancedStatsEnabled: false,
    tipsEnabled: true,
    source: 'live',
    isDivisionMatch: isDivisionMatch ?? true,
    createdBy,
    ...(scheduledAt !== undefined && { scheduledAt }),
    createdAt: Date.now(),
  };

  const ref = await addDoc(matchesCol(), matchData as Match);
  return ref.id;
}

export async function recordHistoricMatch(params: {
  player1Id: string;
  player2Id: string;
  player1Name?: string;
  player2Name?: string;
  player2IsGuest?: boolean;
  divisionId: string;
  seasonId?: string;
  divisionLevelId?: string;
  matchType?: Match['matchType'];
  /** Doubles only: both members of each side. The server derives every flat field from these. */
  side1PlayerIds?: string[];
  side2PlayerIds?: string[];
  createdBy: string;
  sets: RecordedSetInput[];
  isDivisionMatch?: boolean;
}): Promise<string> {
  const callable = httpsCallable<
    Omit<typeof params, 'createdBy'>,
    { success: boolean; matchId: string; status: Match['status'] }
  >(functions, 'recordHistoricMatch');
  const result = await callable({
    player1Id: params.player1Id,
    player2Id: params.player2Id,
    player1Name: params.player1Name,
    player2Name: params.player2Name,
    player2IsGuest: params.player2IsGuest,
    divisionId: params.divisionId,
    seasonId: params.seasonId,
    divisionLevelId: params.divisionLevelId,
    matchType: params.matchType,
    side1PlayerIds: params.side1PlayerIds,
    side2PlayerIds: params.side2PlayerIds,
    sets: params.sets,
    isDivisionMatch: params.isDivisionMatch,
  });
  return result.data.matchId;
}



export async function recordMatchOnBehalf(params: {
  player1Id: string;
  player2Id: string;
  divisionId: string;
  seasonId?: string;
  divisionLevelId?: string;
  matchType?: Match['matchType'];
  /** Doubles only: both members of each side. The server derives every flat field from these. */
  side1PlayerIds?: string[];
  side2PlayerIds?: string[];
  sets: RecordedSetInput[];
  isDivisionMatch?: boolean;
  notifyPlayers?: boolean;
}): Promise<string> {
  const callable = httpsCallable<
    typeof params,
    { success: boolean; matchId: string }
  >(functions, 'recordMatchOnBehalf');
  const result = await callable(params);
  return result.data.matchId;
}

/**
 * For guest matches: submitting auto-confirms since there's no opponent to review.
 */
export async function submitGuestReport(
  matchId: string,
  submittedBy: string,
): Promise<void> {
  const now = Date.now();
  await updateDoc(matchDoc(matchId), {
    status: 'completed',
    completedAt: now,
    reportSubmission: {
      submittedBy,
      submittedAt: now,
      status: 'confirmed',
      confirmedBy: submittedBy,
      confirmedAt: now,
    },
  });
}

/**
 * Links a real player account to a match that was originally recorded against a guest.
 * Updates playerIds so the match appears in both players' match histories.
 *
 * A guest result is confirmed by its recorder alone, so linking a completed one
 * reopens it: the match goes back to `pending_report` with a fresh submission
 * from `linkedBy`, and the newly linked opponent confirms or disputes it like any
 * other report before it counts toward their standings.
 */
export async function linkGuestOpponent(
  matchId: string,
  player2Id: string,
  player2Name: string,
  match: Pick<Match, 'player1Id' | 'status'>,
  linkedBy: string,
): Promise<void> {
  const linkFields = {
    player2Id,
    player2Name,
    player2IsGuest: false,
    playerIds: [match.player1Id, player2Id],
  };
  if (match.status !== 'completed') {
    await updateDoc(matchDoc(matchId), linkFields);
    return;
  }
  await updateDoc(matchDoc(matchId), {
    ...linkFields,
    status: 'pending_report',
    reportSubmission: {
      submittedBy: linkedBy,
      submittedAt: Date.now(),
      status: 'pending_confirmation',
    },
    reportUrl: deleteField(),
  });
}

export async function cancelMatch(matchId: string): Promise<void> {
  await updateDoc(matchDoc(matchId), { status: 'cancelled' });
}

export async function deleteMatch(matchId: string): Promise<void> {
  await deleteDoc(matchDoc(matchId));
}

export async function postponeMatch(
  matchId: string,
  newScheduledAt: number,
): Promise<void> {
  await updateDoc(matchDoc(matchId), { scheduledAt: newScheduledAt });
}

/**
 * Creates a match proposal that the opponent must accept before it becomes scheduled.
 * Mirrors createMatch but writes status: 'proposed'. Guests can't be proposed to.
 */
export async function proposeMatch(params: {
  player1Id: string;
  player2Id: string;
  player1Name?: string;
  player2Name?: string;
  divisionId: string;
  seasonId?: string;
  divisionLevelId?: string;
  matchType?: Match['matchType'];
  createdBy: string;
  scheduledAt: number;
}): Promise<string> {
  const {
    player1Id,
    player2Id,
    player1Name,
    player2Name,
    divisionId,
    seasonId,
    divisionLevelId,
    matchType,
    createdBy,
    scheduledAt,
  } = params;
  const matchData: Omit<Match, 'id'> = {
    divisionId,
    ...(seasonId && { seasonId }),
    ...(divisionLevelId && { divisionLevelId }),
    ...(matchType && { matchType }),
    player1Id,
    player2Id,
    ...(player1Name && { player1Name }),
    ...(player2Name && { player2Name }),
    player2IsGuest: false,
    playerIds: [player1Id, player2Id],
    format: defaultFormat,
    status: 'proposed',
    liveScore: createInitialScore(defaultFormat),
    stats: { player1: { ...EMPTY_STATS }, player2: { ...EMPTY_STATS } },
    advancedStatsEnabled: false,
    tipsEnabled: true,
    source: 'live',
    isDivisionMatch: true,
    createdBy,
    scheduledAt,
    createdAt: Date.now(),
  };
  const ref = await addDoc(matchesCol(), matchData as Match);
  return ref.id;
}

/**
 * Creates a doubles match (four players, two fixed partnerships).
 *
 * Goes through a Cloud Function rather than a direct write: the client-side
 * create rule pins `playerIds` to a two-element array, and validating four
 * players' division membership in rules would exceed the per-request document
 * access limit. The server derives `side1`/`side2`, the team display names, and
 * the flat `player1*`/`player2*` fields from the two side rosters.
 */
export async function createDoublesMatch(params: {
  side1PlayerIds: string[];
  side2PlayerIds: string[];
  divisionId: string;
  seasonId?: string;
  divisionLevelId?: string;
  status?: 'proposed' | 'scheduled';
  scheduledAt?: number;
  isDivisionMatch?: boolean;
}): Promise<string> {
  const callable = httpsCallable<
    typeof params,
    { success: boolean; matchId: string; status: Match['status'] }
  >(functions, 'createDoublesMatch');
  const result = await callable(params);
  return result.data.matchId;
}

/** Proposes a doubles match — the opposing pair accepts or declines it. */
export async function proposeDoublesMatch(params: {
  side1PlayerIds: string[];
  side2PlayerIds: string[];
  divisionId: string;
  seasonId?: string;
  divisionLevelId?: string;
  scheduledAt: number;
}): Promise<string> {
  return createDoublesMatch({ ...params, status: 'proposed' });
}

/** Opponent accepts a proposed match — moves it to 'scheduled'. */
export async function acceptMatchProposal(matchId: string): Promise<void> {
  await updateDoc(matchDoc(matchId), { status: 'scheduled' });
}

/** Opponent declines (or proposer withdraws) a proposed match — moves it to 'cancelled'. */
export async function declineMatchProposal(matchId: string): Promise<void> {
  await updateDoc(matchDoc(matchId), { status: 'cancelled' });
}

export async function startMatch(
  matchId: string,
  server: 'player1' | 'player2',
  advancedStatsEnabled = false,
  liveScore?: LiveScore,
): Promise<void> {
  const startedAt = Date.now();
  const updates: Record<string, any> = {
    status: 'in_progress',
    startedAt,
    currentSetStartedAt: startedAt,
    advancedStatsEnabled,
  };
  if (liveScore) {
    updates.liveScore = {
      ...liveScore,
      server,
      sets: liveScore.sets.map((set, index) =>
        index === liveScore.currentSet ? { ...set, startedAt } : set,
      ),
    };
  } else {
    updates['liveScore.server'] = server;
  }
  await updateDoc(matchDoc(matchId), updates);
}

export type PointAttribution = 'ace' | 'winner' | 'opponent_error';

export async function scorePoint(
  matchId: string,
  _match: Match,
  scorer: 'player1' | 'player2',
  pointAttribution?: PointAttribution,
  /**
   * A client-generated id for this tap. Retrying a failed call with the same id
   * is safe: the server ignores a repeat of the last point it applied.
   */
  pointId?: string,
  /**
   * How long to wait for the server, in milliseconds. The SDK's default is 70
   * seconds; a scorer on court with a weak signal is better served by failing
   * sooner and keeping the point on the device (a retry with the same
   * `pointId` cannot count it twice).
   */
  timeoutMs?: number,
): Promise<{
  nextScore: LiveScore;
  matchWinner?: 'player1' | 'player2';
  tips: TipTrigger[];
}> {
  const callable = httpsCallable<
    { matchId: string; scorer: 'player1' | 'player2'; pointAttribution?: PointAttribution; pointId?: string },
    { nextScore: LiveScore; matchWinner?: 'player1' | 'player2'; tips: TipTrigger[] }
  >(functions, 'scoreMatchPoint', timeoutMs ? { timeout: timeoutMs } : undefined);
  const result = await callable({
    matchId,
    scorer,
    ...(pointAttribution && { pointAttribution }),
    ...(pointId && { pointId }),
  });
  return result.data;
}

export async function undoLastPoint(
  matchId: string,
  match: Match,
): Promise<void> {
  const snapshot = match.undoSnapshot;
  if (!snapshot) return;
  await updateDoc(matchDoc(matchId), {
    liveScore: snapshot.liveScore,
    status: snapshot.status,
    stats: snapshot.stats,
    winner: snapshot.winner ?? deleteField(),
    completedAt: snapshot.completedAt ?? deleteField(),
    currentSetStartedAt: snapshot.currentSetStartedAt ?? deleteField(),
    matchDurationMs: snapshot.matchDurationMs ?? deleteField(),
    undoSnapshot: deleteField(),
    // A report submitted for the finished score no longer describes the match.
    reportSubmission: deleteField(),
  });
}

/** Turns the rule tips shown during live scoring on or off for one match. */
export async function setMatchTipsEnabled(
  matchId: string,
  tipsEnabled: boolean,
): Promise<void> {
  await updateDoc(matchDoc(matchId), { tipsEnabled });
}

/**
 * Either player submits the end-of-match report.
 * The opponent receives a push notification to review and confirm or dispute.
 */
export async function submitMatchReport(
  matchId: string,
  submittedBy: string,
): Promise<void> {
  await updateDoc(matchDoc(matchId), {
    reportSubmission: {
      submittedBy,
      submittedAt: Date.now(),
      status: 'pending_confirmation',
    },
  });
}

/**
 * The non-submitting player confirms the report is accurate.
 * Triggers ranking recalculation and PDF generation via Cloud Function.
 */
export async function confirmMatchReport(
  matchId: string,
  confirmedBy: string,
): Promise<void> {
  await updateDoc(matchDoc(matchId), {
    status: 'completed',
    'reportSubmission.status': 'confirmed',
    'reportSubmission.confirmedBy': confirmedBy,
    'reportSubmission.confirmedAt': Date.now(),
  });
}

/**
 * The non-submitting player disputes the report.
 * Escalates to the division leader via Cloud Function notification.
 */
export async function disputeMatchReport(
  matchId: string,
  disputedBy: string,
): Promise<void> {
  await updateDoc(matchDoc(matchId), {
    status: 'disputed',
    'reportSubmission.status': 'disputed',
    'reportSubmission.disputedBy': disputedBy,
    'reportSubmission.disputedAt': Date.now(),
  });
}

/**
 * A division leader or admin settles a disputed report, or one the opposing
 * side never answered, via a server-side callable that enforces the leader
 * check. Without `sets` it confirms the reported score; with `sets` it records
 * that corrected score instead. Either way the result counts in the standings.
 */
export async function resolveDisputedReport(
  matchId: string,
  sets?: RecordedSetInput[],
): Promise<void> {
  const callable = httpsCallable(functions, 'resolveDisputedReport');
  await callable({ matchId, ...(sets && { sets }) });
}

/**
 * A player asks a division leader or admin to review a confirmed result,
 * optionally with the score they believe is right (from player 1's side).
 * Allowed once per match; the result is unchanged until a reviewer approves.
 */
export async function requestMatchAppeal(
  matchId: string,
  reason: string,
  sets?: RecordedSetInput[],
): Promise<void> {
  const callable = httpsCallable(functions, 'requestMatchAppeal');
  await callable({ matchId, reason, ...(sets && { sets }) });
}

/**
 * A division leader or admin who did not play in the match decides its
 * appeal. Approving saves `sets`, or the player's proposed score when `sets`
 * is omitted; rejecting leaves the result as it was.
 */
export async function decideMatchAppeal(
  matchId: string,
  decision: 'approve' | 'reject',
  options: { sets?: RecordedSetInput[]; note?: string } = {},
): Promise<void> {
  const callable = httpsCallable(functions, 'decideMatchAppeal');
  await callable({
    matchId,
    decision,
    ...(options.sets && { sets: options.sets }),
    ...(options.note?.trim() && { note: options.note.trim() }),
  });
}

export async function editMatchScore(
  matchId: string,
  sets: RecordedSetInput[],
): Promise<void> {
  const { score, winner } = buildRecordedMatchScore(sets);
  await updateDoc(matchDoc(matchId), {
    liveScore: score,
    winner,
    status: 'pending_report',
    completedAt: deleteField(),
    reportSubmission: deleteField(),
    undoSnapshot: deleteField(),
    // The report PDF is rebuilt for the new score once it is confirmed.
    reportUrl: deleteField(),
  });
}

export async function recalculateDivisionRankings(
  divisionId: string,
  normalizeMatches = false,
): Promise<unknown> {
  const callable = httpsCallable(functions, 'recalculateDivisionRankings');
  const result = await callable({ divisionId, normalizeMatches });
  return result.data;
}

export async function repairAllDivisionRankings(
  normalizeMatches = false,
): Promise<unknown> {
  const callable = httpsCallable(functions, 'repairAllDivisionRankings');
  const result = await callable({ normalizeMatches });
  return result.data;
}

/**
 * Subscribes to all in-progress matches for a division in real time.
 * Useful for spectator views and live-match dashboards.
 */
export function useLiveMatches(divisionId: string | null) {
  const [matches, setMatches] = useState<Match[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    if (!divisionId) {
      setMatches([]);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    const unsub = onSnapshot(
      liveMatchesQuery(divisionId),
      (snap) => {
        setMatches(
          snap.docs.map((d) => ({
            id: d.id,
            ...(d.data() as Omit<Match, 'id'>),
          })),
        );
        setError(null);
        setLoading(false);
      },
      (err) => {
        console.error('Failed to load live matches:', err);
        setMatches([]);
        setError(err);
        setLoading(false);
      },
    );
    return unsub;
  }, [divisionId]);

  return { matches, loading, error };
}

/**
 * Subscribes to a division's results a leader can settle with
 * `resolveDisputedReport()`: disputed reports, and submitted reports the
 * opposing side has not answered. Oldest first, so the longest wait leads.
 */
export function useReportsAwaitingResolution(divisionId: string | null | undefined) {
  const [matches, setMatches] = useState<Match[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!divisionId) {
      setMatches([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    const unsub = onSnapshot(
      reportsAwaitingResolutionQuery(divisionId),
      (snap) => {
        const awaiting = snap.docs
          .map((d) => ({ id: d.id, ...(d.data() as Omit<Match, 'id'>) }))
          .filter((m) => m.status === 'disputed' || !!m.reportSubmission)
          .sort(
            (a, b) =>
              (a.reportSubmission?.submittedAt ?? a.completedAt ?? 0) -
              (b.reportSubmission?.submittedAt ?? b.completedAt ?? 0),
          );
        setMatches(awaiting);
        setLoading(false);
      },
      (err) => {
        console.error('Failed to load reports awaiting resolution:', err);
        setMatches([]);
        setLoading(false);
      },
    );
    return unsub;
  }, [divisionId]);

  return { matches, loading };
}

/**
 * Subscribes to a division's results with an appeal waiting for a decision
 * from `decideMatchAppeal()`. Oldest appeal first.
 */
export function useAppealsAwaitingDecision(divisionId: string | null | undefined) {
  const [matches, setMatches] = useState<Match[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!divisionId) {
      setMatches([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    const unsub = onSnapshot(
      appealsAwaitingDecisionQuery(divisionId),
      (snap) => {
        setMatches(
          snap.docs
            .map((d) => ({ id: d.id, ...(d.data() as Omit<Match, 'id'>) }))
            .sort((a, b) => (a.appeal?.requestedAt ?? 0) - (b.appeal?.requestedAt ?? 0)),
        );
        setLoading(false);
      },
      (err) => {
        console.error('Failed to load appeals awaiting a decision:', err);
        setMatches([]);
        setLoading(false);
      },
    );
    return unsub;
  }, [divisionId]);

  return { matches, loading };
}
