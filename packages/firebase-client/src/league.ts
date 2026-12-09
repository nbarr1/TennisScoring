import { useEffect, useState } from 'react';
import { onSnapshot, query, where } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { isReportWindowClosed, type Division, type Match, type MessageReport } from '@tennis/shared';
import { divisionDoc, matchesCol, messageReportsCol } from './collections';
import { functions } from './config';

/**
 * Adds (`leader: true`) or removes a division leader through the `setDivisionLeader`
 * callable. A leader may add leaders and step down once another leader exists; only an
 * admin removes someone else. The account's role follows: it gains `division_leader`,
 * and loses it once it leads nothing.
 */
export async function setDivisionLeader(input: {
  divisionId: string;
  userId: string;
  leader: boolean;
}): Promise<{ changed: boolean; role?: string }> {
  const callable = httpsCallable<typeof input, { changed: boolean; role?: string }>(
    functions,
    'setDivisionLeader',
  );
  return (await callable(input)).data;
}

/** Makes one of the caller's divisions their active one. */
export async function setActiveDivision(divisionId: string): Promise<{ changed: boolean }> {
  const callable = httpsCallable<{ divisionId: string }, { changed: boolean }>(functions, 'setActiveDivision');
  return (await callable({ divisionId })).data;
}

/**
 * Marks the division's current season, or clears the mark (`null`) to follow the
 * calendar. Recalculates the division's standings.
 */
export async function setDivisionCurrentSeason(input: {
  divisionId: string;
  seasonId: string | null;
}): Promise<{ changed: boolean; seasonId: string | null }> {
  const callable = httpsCallable<typeof input, { changed: boolean; seasonId: string | null }>(
    functions,
    'setDivisionCurrentSeason',
  );
  return (await callable(input)).data;
}

/**
 * Live subscription to one division document, or `null` while it loads, when it
 * doesn't exist, or when the caller can't read it. Screens read `leaderIds` from it to
 * decide whether to offer leader controls, and `activeSeasonId` for the season to open.
 */
export function useDivision(divisionId: string | null | undefined): {
  division: Division | null;
  loading: boolean;
} {
  const [division, setDivision] = useState<Division | null>(null);
  const [loading, setLoading] = useState(!!divisionId);

  useEffect(() => {
    if (!divisionId) {
      setDivision(null);
      setLoading(false);
      return undefined;
    }
    setLoading(true);
    return onSnapshot(
      divisionDoc(divisionId),
      (snap) => {
        setDivision(snap.exists() ? { ...snap.data(), id: snap.id } : null);
        setLoading(false);
      },
      () => {
        setDivision(null);
        setLoading(false);
      },
    );
  }, [divisionId]);

  return { division, loading };
}

/** What waits on a leader or admin in one division. */
export interface DivisionAttention {
  divisionId: string;
  disputed: number;
  /** Reports the opposing side didn't answer within the 48-hour window. */
  overdueReports: number;
  appeals: number;
  messageReports: number;
}

/**
 * For app admins: every division with something waiting, across the whole league, so
 * an admin doesn't have to open each division to find a dispute. Pass `enabled: false`
 * for anyone else, whose rules would refuse these queries.
 */
export function useLeagueAttention(enabled: boolean): {
  divisions: DivisionAttention[];
  loading: boolean;
  error: Error | null;
} {
  const [matches, setMatches] = useState<Match[] | null>(null);
  const [appeals, setAppeals] = useState<Match[] | null>(null);
  const [reports, setReports] = useState<MessageReport[] | null>(null);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    if (!enabled) {
      setMatches([]);
      setAppeals([]);
      setReports([]);
      return undefined;
    }
    const fail = (err: Error) => setError(err);
    const unsubs = [
      onSnapshot(
        query(matchesCol(), where('status', 'in', ['disputed', 'pending_report'])),
        (snap) => setMatches(snap.docs.map((d) => ({ ...d.data(), id: d.id }))),
        fail,
      ),
      onSnapshot(
        query(matchesCol(), where('appeal.status', '==', 'pending')),
        (snap) => setAppeals(snap.docs.map((d) => ({ ...d.data(), id: d.id }))),
        fail,
      ),
      onSnapshot(
        query(messageReportsCol(), where('status', '==', 'pending')),
        (snap) => setReports(snap.docs.map((d) => ({ ...d.data(), id: d.id }))),
        fail,
      ),
    ];
    return () => unsubs.forEach((unsub) => unsub());
  }, [enabled]);

  const byDivision = new Map<string, DivisionAttention>();
  const entry = (divisionId: string) => {
    let found = byDivision.get(divisionId);
    if (!found) {
      found = { divisionId, disputed: 0, overdueReports: 0, appeals: 0, messageReports: 0 };
      byDivision.set(divisionId, found);
    }
    return found;
  };
  const now = Date.now();
  for (const m of matches ?? []) {
    if (!m.divisionId) continue;
    if (m.status === 'disputed') entry(m.divisionId).disputed += 1;
    else if (m.reportSubmission && isReportWindowClosed(m, now)) entry(m.divisionId).overdueReports += 1;
  }
  for (const m of appeals ?? []) if (m.divisionId) entry(m.divisionId).appeals += 1;
  for (const r of reports ?? []) if (r.divisionId) entry(r.divisionId).messageReports += 1;

  return {
    divisions: [...byDivision.values()],
    loading: enabled && (matches === null || appeals === null || reports === null) && !error,
    error,
  };
}
