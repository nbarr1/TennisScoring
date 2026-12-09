"use client";

import { setDivisionCurrentSeason, useLeagueAttention } from "@tennis/firebase-client";
import { currentSeasonForDate, divisionCurrentSeason, parseSeasonId, type Division } from "@tennis/shared";
import { Button, InlineAlert, useAsyncAction } from "../shared/ui";
import { plural } from "./AdminParts";
import { styles } from "./adminStyles";

/**
 * The division's current season: the one every player's dashboard and Matches open on,
 * and the one new matches default to. Leaders mark it here so a season that runs past
 * June 30 or December 31 stays current, and move the division on when it ends.
 */
export function CurrentSeasonControl({
  division,
  selectedSeasonId,
  selectedSeasonName,
}: {
  division: Division;
  selectedSeasonId: string;
  selectedSeasonName: string;
}): React.JSX.Element {
  const current = divisionCurrentSeason(division);
  const marked = parseSeasonId(division.activeSeasonId);
  const calendar = currentSeasonForDate();
  const change = useAsyncAction(
    (seasonId: string | null) => setDivisionCurrentSeason({ divisionId: division.id, seasonId }),
    {
      successMessage: (result) =>
        result?.seasonId
          ? `${parseSeasonId(result.seasonId)?.name ?? result.seasonId} is now the current season.`
          : "The current season now follows the calendar.",
      errorMessage: "Couldn't change the current season. Try again.",
    },
  );
  return (
    <section aria-labelledby="admin-current-season" style={styles.blockGap}>
      <p id="admin-current-season" style={{ ...styles.attentionText, margin: 0 }}>
        <strong>Current season: {current.name}.</strong>{" "}
        {marked
          ? "Set by a leader, so it stays current until a leader changes it."
          : `Follows the calendar, so it becomes ${calendar.half === "spring" ? "Fall" : "Spring"} on ${
              calendar.half === "spring" ? "July 1" : "January 1"
            }.`}{" "}
        Players&rsquo; standings and new matches open on it.
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
        {selectedSeasonId !== current.id ? (
          <Button size="sm" variant="secondary" pending={change.pending} onClick={() => void change.run(selectedSeasonId)}>
            Make {selectedSeasonName} the current season
          </Button>
        ) : !marked ? (
          <Button size="sm" variant="secondary" pending={change.pending} onClick={() => void change.run(selectedSeasonId)}>
            Keep {selectedSeasonName} current past its end date
          </Button>
        ) : null}
        {marked ? (
          <Button size="sm" variant="secondary" pending={change.pending} onClick={() => void change.run(null)}>
            Follow the calendar
          </Button>
        ) : null}
      </div>
      {change.error ? <InlineAlert tone="error">{change.error}</InlineAlert> : null}
    </section>
  );
}

/**
 * For app admins: every division with something waiting, so a dispute, an overdue
 * report, an appeal, or a reported message anywhere in the league is one click away.
 */
export function LeagueAttention({
  divisionNames,
  currentDivisionId,
  onOpenDivision,
}: {
  divisionNames: Map<string, string>;
  currentDivisionId: string | null;
  onOpenDivision: (divisionId: string) => void;
}): React.JSX.Element | null {
  const { divisions, loading, error } = useLeagueAttention(true);
  if (loading) return null;
  if (error) {
    return (
      <InlineAlert tone="error" title="Couldn't load what's waiting across the league." style={styles.blockGap}>
        Refresh the page to try again.
      </InlineAlert>
    );
  }
  const waiting = divisions
    .filter((d) => d.disputed + d.overdueReports + d.appeals + d.messageReports > 0)
    .sort((a, b) => (divisionNames.get(a.divisionId) ?? "").localeCompare(divisionNames.get(b.divisionId) ?? ""));
  return (
    <section aria-labelledby="league-attention-title" style={styles.attention}>
      <h2 id="league-attention-title" style={styles.attentionTitle}>
        Across the league
      </h2>
      {waiting.length === 0 ? (
        <p style={{ ...styles.attentionText, margin: 0 }}>Nothing is waiting in any division.</p>
      ) : (
        <ul style={styles.attentionList}>
          {waiting.map((d) => {
            const parts = [
              d.disputed ? plural(d.disputed, "disputed result", "disputed results") : null,
              d.overdueReports ? plural(d.overdueReports, "overdue report", "overdue reports") : null,
              d.appeals ? plural(d.appeals, "appeal", "appeals") : null,
              d.messageReports ? plural(d.messageReports, "reported message", "reported messages") : null,
            ].filter(Boolean);
            return (
              <li key={d.divisionId} style={styles.attentionItem}>
                <span style={styles.attentionText}>
                  <strong>{divisionNames.get(d.divisionId) ?? "Unknown division"}</strong>: {parts.join(", ")}
                </span>
                {d.divisionId !== currentDivisionId ? (
                  <Button size="sm" variant="secondary" onClick={() => onOpenDivision(d.divisionId)}>
                    Open division
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
