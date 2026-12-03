import type { LiveScore, MatchFormat_Config, Player } from '../types/match';
import { applyPoint } from './scoreEngine';

/**
 * Points scored while the phone couldn't reach the server.
 *
 * The mobile match screen keeps them on the device in tap order and sends them
 * to `scoreMatchPoint` one at a time once the connection is back. Each carries
 * the id that call's duplicate check reads, so a point whose reply was lost is
 * not counted twice when it is sent again. Until the server has them, the
 * scoreboard shows the stored score with the queue played on top.
 */
export interface QueuedPoint {
  pointId: string;
  scorer: Player;
  pointAttribution?: 'ace' | 'winner' | 'opponent_error';
  queuedAt: number;
}

/** How many applied point ids a match keeps for the duplicate check. */
export const RECENT_POINT_IDS_LIMIT = 50;

/** `recentPointIds` after applying `pointId`: appended, deduplicated, and capped. */
export function appendRecentPointId(
  recent: readonly string[] | undefined,
  pointId: string,
  limit: number = RECENT_POINT_IDS_LIMIT,
): string[] {
  const next = (recent ?? []).filter((id) => id !== pointId);
  next.push(pointId);
  return next.slice(-limit);
}

/** Whether the server has already applied `pointId`, by the match's `lastPointId` and `recentPointIds`. */
export function isPointAlreadyApplied(
  match: { lastPointId?: string; recentPointIds?: readonly string[] },
  pointId: string,
): boolean {
  return match.lastPointId === pointId || (match.recentPointIds ?? []).includes(pointId);
}

/**
 * The queued points the server has not applied yet. `lastPointId` is the id of
 * the last point the server applied (the match's `lastPointId`), and
 * `recentPointIds` the ids of the points it applied recently, from any device.
 * The queue is sent in order, so every queued point up to and including the
 * last one the server has has already landed. Reading these from the match
 * document, rather than trusting the reply, keeps the scoreboard right
 * whichever of the reply and the document update arrives first.
 *
 * Checking only `lastPointId` was not enough: once another device scored, it
 * no longer named this device's point, and the whole queue was shown and sent
 * again.
 */
export function unappliedQueuedPoints(
  queue: readonly QueuedPoint[],
  lastPointId: string | undefined,
  recentPointIds?: readonly string[],
): QueuedPoint[] {
  const applied = new Set(recentPointIds ?? []);
  if (lastPointId) applied.add(lastPointId);
  if (applied.size === 0) return [...queue];
  let lastApplied = -1;
  queue.forEach((point, index) => {
    if (applied.has(point.pointId)) lastApplied = index;
  });
  return queue.slice(lastApplied + 1);
}

/**
 * The score with `queue` played on top of `score`. Stops at the point that wins
 * the match: anything after it could never be applied.
 */
export function projectQueuedPoints(
  score: LiveScore,
  format: MatchFormat_Config,
  queue: readonly QueuedPoint[],
): { score: LiveScore; matchWinner?: Player; applied: number } {
  let current = score;
  let applied = 0;
  for (const point of queue) {
    const result = applyPoint(current, point.scorer, format);
    current = result.nextScore;
    applied += 1;
    if (result.matchWinner) return { score: current, matchWinner: result.matchWinner, applied };
  }
  return { score: current, applied };
}
