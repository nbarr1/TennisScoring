"use client";

import type { Dispatch, SetStateAction } from "react";
import type { DivisionLevel, DivisionMatchType, Match } from "@tennis/shared";
import { IconRefresh } from "@tabler/icons-react";
import { Button, Dialog, InlineAlert, LoadingBlock } from "../shared/ui";
import type { AsyncAction } from "../shared/ui";
import { CheckboxRow, DialogCancelButton, Field, plural } from "./AdminParts";
import {
  MATCH_TYPE_LABELS,
  formatShortDate,
  playerStatusLabel,
  type AdminSeason,
  type RosterRow,
} from "./adminModel";
import { styles } from "./adminStyles";

type LinkActionMessage = { targetUserId: string; message: string; kind: "link" | "contact" } | null;

/**
 * The player detail dialog opened from a roster row: season details, contact
 * update, historic-match linking, and the undo for each.
 */
export type PlayerDetailDialogProps = {
  detailRow: RosterRow | null;
  closePlayerDetail: () => void;
  adminSeason: AdminSeason;
  adminSeasonLevels: DivisionLevel[];
  noLevelsYet: boolean;
  effectiveLevelIds: (row: RosterRow) => string[];
  /** The match types the season has levels for; the form has a level field for each. */
  seasonMatchTypes: DivisionMatchType[];
  levelLabel: (levelId: string) => string;
  otherSeasonIds: Set<string>;
  otherSeasonNames: (userId: string) => string;
  detailDirty: boolean;
  detailBusy: boolean;
  detailRegistered: boolean;
  editName: string;
  setEditName: (value: string) => void;
  editLevelIds: Partial<Record<DivisionMatchType, string>>;
  setEditLevelIds: Dispatch<SetStateAction<Partial<Record<DivisionMatchType, string>>>>;
  /** Whether this player leads the division, and the controls to change it. */
  leadership: {
    isLeader: boolean;
    isSelf: boolean;
    canRemove: boolean;
    registered: boolean;
    action: AsyncAction<[string, boolean], unknown>;
    onChange: (leader: boolean) => void;
  } | null;
  editStatus: "active" | "waitlisted";
  setEditStatus: (value: "active" | "waitlisted") => void;
  editEmail: string;
  setEditEmail: (value: string) => void;
  editPhone: string;
  setEditPhone: (value: string) => void;
  savePlayer: AsyncAction<[], unknown>;
  updateContact: AsyncAction<[], unknown>;
  undoContact: AsyncAction<[], unknown>;
  linkMatches: AsyncAction<[], unknown>;
  undoLink: AsyncAction<[], unknown>;
  linkActionMessage: LinkActionMessage;
  setLinkActionMessage: (message: LinkActionMessage) => void;
  lastContactAction: { targetUserId: string; previousEmail: string; previousPhone?: string } | null;
  lastLinkAction: { sourceUserId?: string; targetUserId: string; matchIds: string[] } | null;
  candidateMatchState: "loading" | "ready" | "error";
  candidateMatches: Match[];
  setCandidateMatchRefreshKey: Dispatch<SetStateAction<number>>;
  selectedMatchIds: string[];
  setSelectedMatchIds: Dispatch<SetStateAction<string[]>>;
};

export function PlayerDetailDialog({
  detailRow,
  closePlayerDetail,
  adminSeason,
  adminSeasonLevels,
  noLevelsYet,
  effectiveLevelIds,
  seasonMatchTypes,
  levelLabel,
  otherSeasonIds,
  otherSeasonNames,
  detailDirty,
  detailBusy,
  detailRegistered,
  editName,
  setEditName,
  editLevelIds,
  setEditLevelIds,
  leadership,
  editStatus,
  setEditStatus,
  editEmail,
  setEditEmail,
  editPhone,
  setEditPhone,
  savePlayer,
  updateContact,
  undoContact,
  linkMatches,
  undoLink,
  linkActionMessage,
  setLinkActionMessage,
  lastContactAction,
  lastLinkAction,
  candidateMatchState,
  candidateMatches,
  setCandidateMatchRefreshKey,
  selectedMatchIds,
  setSelectedMatchIds,
}: PlayerDetailDialogProps): React.JSX.Element {
  return (
    <Dialog
      open={detailRow !== null}
      onClose={closePlayerDetail}
      title={detailRow?.player.displayName ?? "Player"}
      description={
        detailRow
          ? `${playerStatusLabel(detailRow.player)}${detailRow.membership?.status === "waitlisted" ? " · Waitlisted" : ""} · ${
              effectiveLevelIds(detailRow).length > 0
                ? `${effectiveLevelIds(detailRow).map(levelLabel).join(" and ")} in ${adminSeason.name}`
                : otherSeasonIds.has(detailRow.player.id)
                  ? `Not in ${adminSeason.name} (in ${otherSeasonNames(detailRow.player.id)}). Save to add them.`
                  : `Unassigned in ${adminSeason.name}`
            }`
          : undefined
      }
      size="lg"
      dirty={detailDirty}
      dismissible={!detailBusy}
      footer={<DialogCancelButton label="Close" disabled={detailBusy} />}
    >
      {detailRow ? (
        <div style={styles.detailBody}>
          <section aria-labelledby="detail-season-title">
            <h3 id="detail-season-title" style={styles.subTitle}>Season details</h3>
            {noLevelsYet ? (
              <InlineAlert tone="info" role={null} style={styles.blockGap}>
                Create a division level for {adminSeason.name} before saving this player.
              </InlineAlert>
            ) : null}
            <form
              style={styles.fieldGrid}
              onSubmit={(event) => {
                event.preventDefault();
                void savePlayer.run();
              }}
              id="detail-form"
            >
              <Field id="detail-name" label="Name">
                <input
                  id="detail-name"
                  style={styles.input}
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  maxLength={80}
                  autoComplete="off"
                  required
                />
              </Field>
              {seasonMatchTypes.map((type) => {
                const typeLevels = adminSeasonLevels.filter(
                  (level) => (level.matchType ?? "singles") === type,
                );
                const id = `detail-level-${type}`;
                const onlyType = seasonMatchTypes.length === 1;
                return (
                  <Field
                    key={type}
                    id={id}
                    label={onlyType ? "Division level" : `${MATCH_TYPE_LABELS[type]} level`}
                  >
                    <select
                      id={id}
                      style={styles.input}
                      value={editLevelIds[type] ?? ""}
                      onChange={(e) => {
                        const value = e.target.value;
                        setEditLevelIds((current) => ({ ...current, [type]: value || undefined }));
                      }}
                    >
                      {onlyType ? null : <option value="">No {MATCH_TYPE_LABELS[type].toLowerCase()} level</option>}
                      {typeLevels.map((level) => (
                        <option key={level.id} value={level.id}>
                          {level.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                );
              })}
              {leadership ? <LeadershipField leadership={leadership} /> : null}
              <Field id="detail-status" label="Status">
                <select
                  id="detail-status"
                  style={styles.input}
                  value={editStatus}
                  onChange={(e) =>
                    setEditStatus(e.target.value as "active" | "waitlisted")
                  }
                >
                  <option value="active">Active</option>
                  <option value="waitlisted">Waitlisted</option>
                </select>
              </Field>
              <Field id="detail-email" label="Email">
                <input
                  id="detail-email"
                  type="email"
                  value={editEmail}
                  onChange={(e) => setEditEmail(e.target.value)}
                  maxLength={254}
                  autoComplete="off"
                  readOnly={detailRegistered}
                  aria-describedby="detail-contact-hint"
                  style={{ ...styles.input, ...(detailRegistered ? styles.inputReadOnly : {}) }}
                />
              </Field>
              <Field id="detail-phone" label="Phone (optional)">
                <input
                  id="detail-phone"
                  type="tel"
                  value={editPhone}
                  onChange={(e) => setEditPhone(e.target.value)}
                  maxLength={40}
                  autoComplete="off"
                  readOnly={detailRegistered}
                  aria-describedby="detail-contact-hint"
                  style={{ ...styles.input, ...(detailRegistered ? styles.inputReadOnly : {}) }}
                />
              </Field>
            </form>
            <p id="detail-contact-hint" style={styles.hint}>
              {detailRegistered
                ? `${detailRow.player.displayName} has an account and manages their own email and phone from their profile.`
                : "This player is a placeholder. Save contact only updates the email and phone without changing their season details."}
            </p>
            <div style={styles.actionsRow}>
              <Button
                type="submit"
                form="detail-form"
                pending={savePlayer.pending}
                pendingLabel="Saving…"
                disabled={
                  (detailBusy && !savePlayer.pending) ||
                  !editName.trim() ||
                  !seasonMatchTypes.some((type) => editLevelIds[type])
                }
              >
                Save player
              </Button>
              {detailRegistered ? null : (
                <Button
                  variant="secondary"
                  pending={updateContact.pending}
                  pendingLabel="Saving…"
                  disabled={(detailBusy && !updateContact.pending) || !editEmail.trim()}
                  onClick={() => void updateContact.run()}
                >
                  Save contact only
                </Button>
              )}
            </div>
            {savePlayer.error ? (
              <InlineAlert tone="error" style={styles.blockGapTop}>
                {savePlayer.error}
              </InlineAlert>
            ) : null}
            {updateContact.error ? (
              <InlineAlert tone="error" style={styles.blockGapTop}>
                {updateContact.error}
              </InlineAlert>
            ) : null}
            {undoContact.error ? (
              <InlineAlert tone="error" style={styles.blockGapTop}>
                {undoContact.error}
              </InlineAlert>
            ) : null}
            {linkActionMessage?.targetUserId === detailRow.player.id && linkActionMessage.kind === "contact" ? (
              <InlineAlert
                tone="success"
                role={null}
                style={styles.blockGapTop}
                onDismiss={() => setLinkActionMessage(null)}
                action={
                  lastContactAction?.previousEmail ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      pending={undoContact.pending}
                      pendingLabel="Undoing…"
                      disabled={detailBusy && !undoContact.pending}
                      onClick={() => void undoContact.run()}
                    >
                      Undo contact change
                    </Button>
                  ) : undefined
                }
              >
                {linkActionMessage.message}
              </InlineAlert>
            ) : null}
          </section>

          <section aria-labelledby="detail-link-title" style={styles.detailSection}>
            <h3 id="detail-link-title" style={styles.subTitle}>Link recorded matches</h3>
            <fieldset style={styles.fieldset}>
              <legend style={styles.legendQuiet}>
                Which of these recorded matches did {detailRow.player.displayName} play in?
              </legend>
              {candidateMatchState === "loading" ? (
                <LoadingBlock label="Loading recorded matches…" rows={2} rowHeight={24} />
              ) : candidateMatchState === "error" ? (
                <InlineAlert
                  tone="error"
                  action={
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<IconRefresh size={16} aria-hidden="true" />}
                      onClick={() => setCandidateMatchRefreshKey((key) => key + 1)}
                    >
                      Try again
                    </Button>
                  }
                >
                  Couldn&rsquo;t load the recorded matches for this division.
                </InlineAlert>
              ) : candidateMatches.length > 0 ? (
                <ul style={styles.matchChecklist}>
                  {candidateMatches.map((m) => {
                    const date = formatShortDate(m.completedAt ?? m.createdAt);
                    return (
                      <li key={m.id}>
                        <CheckboxRow
                          checked={selectedMatchIds.includes(m.id)}
                          disabled={detailBusy}
                          onChange={(checked) =>
                            setSelectedMatchIds((prev) =>
                              checked ? [...prev, m.id] : prev.filter((id) => id !== m.id),
                            )
                          }
                          description={date ?? undefined}
                        >
                          {m.player1Name || "Player 1"} vs {m.player2Name || "Player 2"}
                        </CheckboxRow>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p style={styles.hint}>
                  No recorded matches to link. Matches already linked to two player profiles are
                  hidden.
                </p>
              )}
            </fieldset>
            <div style={styles.actionsRow}>
              <Button
                variant="secondary"
                pending={linkMatches.pending}
                pendingLabel="Linking…"
                disabled={(detailBusy && !linkMatches.pending) || selectedMatchIds.length === 0}
                onClick={() => void linkMatches.run()}
              >
                {selectedMatchIds.length > 0
                  ? `Link ${plural(selectedMatchIds.length, "match", "matches")}`
                  : "Link selected matches"}
              </Button>
              <Button
                variant="quiet"
                pending={undoLink.pending}
                pendingLabel="Undoing…"
                disabled={(detailBusy && !undoLink.pending) || !lastLinkAction?.sourceUserId}
                onClick={() => void undoLink.run()}
              >
                Undo last link
              </Button>
            </div>
            {linkMatches.error ? (
              <InlineAlert
                tone="error"
                style={styles.blockGapTop}
                action={
                  <Button size="sm" variant="secondary" onClick={() => void linkMatches.run()}>
                    Try again
                  </Button>
                }
              >
                {linkMatches.error}
              </InlineAlert>
            ) : null}
            {undoLink.error ? (
              <InlineAlert tone="error" style={styles.blockGapTop}>
                {undoLink.error}
              </InlineAlert>
            ) : null}
            {linkActionMessage?.targetUserId === detailRow.player.id && linkActionMessage.kind === "link" ? (
              <InlineAlert
                tone="success"
                role={null}
                style={styles.blockGapTop}
                onDismiss={() => setLinkActionMessage(null)}
              >
                {linkActionMessage.message}
              </InlineAlert>
            ) : null}
          </section>
        </div>
      ) : null}
    </Dialog>
  );
}

/**
 * Who leads the division. Unlike the rest of the form this applies at once, through the
 * setDivisionLeader callable, since it changes who can manage the division rather than
 * this season's roster.
 */
function LeadershipField({
  leadership,
}: {
  leadership: NonNullable<PlayerDetailDialogProps["leadership"]>;
}): React.JSX.Element {
  const { isLeader, isSelf, canRemove, registered, action, onChange } = leadership;
  let hint: string;
  if (isLeader) {
    hint = canRemove
      ? isSelf
        ? "You lead this division. Step down when another leader can take over."
        : "Leads this division: manages the roster, settles results, and sees contact details."
      : isSelf
        ? "You're this division's only leader. Make another player a leader before you step down."
        : "Leads this division. Only an app administrator can remove another leader.";
  } else {
    hint = registered
      ? "A leader manages this roster, settles disputed results, and sees every player's contact details."
      : "Only a player with their own account can lead. Invite them first.";
  }
  return (
    <Field id="detail-leadership" label="Leadership" hint={hint}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {isLeader ? (
          <Button
            id="detail-leadership"
            aria-describedby="detail-leadership-hint"
            variant="secondary"
            size="sm"
            pending={action.pending}
            disabled={!canRemove}
            onClick={() => onChange(false)}
          >
            {isSelf ? "Step down as leader" : "Remove as leader"}
          </Button>
        ) : (
          <Button
            id="detail-leadership"
            aria-describedby="detail-leadership-hint"
            variant="secondary"
            size="sm"
            pending={action.pending}
            disabled={!registered}
            onClick={() => onChange(true)}
          >
            Make a leader
          </Button>
        )}
        {action.error ? <InlineAlert tone="error">{action.error}</InlineAlert> : null}
      </div>
    </Field>
  );
}
