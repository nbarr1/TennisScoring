"use client";

export const dynamic = "force-dynamic";

import { AppNav } from "../shared/AppNav";
import { useState, useEffect, useMemo, useRef, useCallback, useDeferredValue } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import { onSnapshot, getDoc, getDocs } from "firebase/firestore";
import {
  divisionsCol,
  userDoc,
  profileDoc,
  divisionDoc,
  matchesCol,
  rankingsCol,
  usersCol,
  createDivision as createDivisionShared,
  mergeDivisionPlayerRecords,
  recalculateDivisionRankings,
  updateDivisionPlayerEmail as updateDivisionPlayerEmailShared,
  upsertDivisionLevel,
  exportDivisionCsv,
  useAuthUser,
  useDivisionLevels,
  useDivisionMemberContacts,
  useDivisionMemberships,
  useDivisionRosteredSeasons,
  upsertDivisionMembership,
  setDivisionLeader,
  removeDivisionMembership,
  useRankings,
  previewRoundRobinSchedule,
  publishRoundRobinSchedule,
  useDivisionMessageReports,
  useReportsAwaitingResolution,
  useAppealsAwaitingDecision,
  resolveMessageReport,
  readableUserDoc,
} from "@tennis/firebase-client";
import {
  DIVISION_MATCH_TYPES,
  currentSeasonForDate,
  divisionCurrentSeason,
  divisionLevelMatchType,
  formatDivisionLevelName,
  levelIdsByMatchType,
  matchTypesOfLevels,
  type Division,
  type DivisionMatchType,
  type DivisionSkillLevel,
  type DivisionMembership,
  type Match,
  type PlayerRanking,
  type User,
  type RoundRobinMatchup,
  type MessageReport,
  isAdminRole,
  isPrivilegedRole,
  isFailure,
  parseSeasonId,
  seasonOptionsWithData,
  mapWithConcurrency,
  parseRosterPaste,
  isMatchParticipant,
} from "@tennis/shared";
import { query, where } from "firebase/firestore";
import {
  Button,
  ConfirmDialog,
  InlineAlert,
  LoadingBlock,
  describeError,
  useAnnounce,
  useAsyncAction,
} from "../shared/ui";
import { CountPill, DIVISION_ACCESS_HINTS, Field, PermissionHints, plural } from "./AdminParts";
import {
  LEVEL_COMMIT_DELAY_MS,
  OTHER_SEASONS_FILTER,
  PartialWriteError,
  ROSTER_UNAVAILABLE_MESSAGE,
  ROSTER_MEMBERSHIP_STATUSES,
  ROSTER_WRITE_CONCURRENCY,
  SAVED_FLASH_MS,
  TABS,
  normalizedName,
  rosterLine,
  seasonNameFromId,
  slotKey,
  timestampMillis,
  type AdminTab,
  type FocusTarget,
  type RosterAlert,
  type RosterRow,
  type ToolPanel,
} from "./adminModel";
import { DivisionsPanel, LevelFormDialog } from "./DivisionsPanel";
import { PlayerDetailDialog } from "./PlayerDetailDialog";
import { CurrentSeasonControl, LeagueAttention } from "./LeagueParts";
import { AddPlayerDialog, ImportRosterDialog } from "./RosterDialogs";
import { RosterPanel } from "./RosterPanel";
import { ToolsPanel } from "./ToolsPanel";
import { usePlayoffAdmin } from "./usePlayoffAdmin";
import { styles } from "./adminStyles";
import css from "./admin.module.css";

/*
 * The admin page owns every piece of admin state (the page-level season, the
 * roster's optimistic level writes, the scheduler's choices, the open dialog)
 * and every handler. The tab panels and dialogs in this folder only render
 * it, so switching tabs never resets a half-built schedule or a pending row,
 * exactly as when they were one file.
 */
/** Per-viewer memory of the division a multi-division leader last opened. */
const ADMIN_DIVISION_STORAGE_PREFIX = "admin-division:";

function readStoredAdminDivision(uid: string): string | null {
  try {
    return window.localStorage.getItem(ADMIN_DIVISION_STORAGE_PREFIX + uid);
  } catch {
    return null;
  }
}

function writeStoredAdminDivision(uid: string, divisionId: string) {
  try {
    window.localStorage.setItem(ADMIN_DIVISION_STORAGE_PREFIX + uid, divisionId);
  } catch {
    // Storage can be unavailable (private window, blocked site data); the picker still works.
  }
}

/**
 * A division the header's picker lists, and how the signed-in account relates to it. A
 * division leader is offered the divisions they lead. An app developer (or admin) is offered
 * every division, active or not, whatever they lead or play in.
 */
type AdminDivisionRelation = "leader" | "player" | "other" | "demo";
type AdminDivisionOption = { id: string; name: string; relation: AdminDivisionRelation };

const DIVISION_GROUP_LABELS: Record<AdminDivisionRelation, string> = {
  leader: "Divisions you lead",
  player: "Divisions you play in",
  other: "Other divisions",
  demo: "Demo league (sandbox)",
};

/** The signed-in account's role and active division, read once by the access gate. */
type AdminViewer = { role: string | null; divisionId: string | null };

/*
 * A leader can run more than one division. The picker lives above the page so that choosing
 * another division remounts the page: every piece of state below (roster selection, pending
 * level writes, drafts, the scheduler's player list, the open dialog) belongs to one division,
 * and a remount is the one way none of it can carry over into the next. The season carries
 * over, since it means the same thing in every division.
 */
export default function AdminRoute(): React.JSX.Element {
  const { firebaseUser } = useAuthUser();
  const uid = firebaseUser?.uid ?? null;
  // undefined until storage has been read, so the page doesn't subscribe for the wrong division first.
  const [selection, setSelection] = useState<{ uid: string | null; divisionId: string | null } | undefined>(
    undefined,
  );
  // null until the admin picks a season; each division then opens on its own current season.
  const [seasonId, setSeasonId] = useState<string | null>(null);
  useEffect(() => {
    setSelection({ uid, divisionId: uid ? readStoredAdminDivision(uid) : null });
  }, [uid]);
  const selectDivision = useCallback(
    (divisionId: string) => {
      if (uid) writeStoredAdminDivision(uid, divisionId);
      setSelection({ uid, divisionId });
    },
    [uid],
  );
  const ready = selection !== undefined && selection.uid === uid;
  return (
    <AdminPage
      key={ready ? selection.divisionId ?? "default" : "pending"}
      preferredDivisionId={ready ? selection.divisionId : null}
      selectionReady={ready}
      onSelectDivision={selectDivision}
      initialSeasonId={seasonId}
      onSeasonChange={setSeasonId}
    />
  );
}

function AdminPage({
  preferredDivisionId,
  selectionReady,
  onSelectDivision,
  initialSeasonId,
  onSeasonChange,
}: {
  preferredDivisionId: string | null;
  selectionReady: boolean;
  onSelectDivision: (divisionId: string) => void;
  initialSeasonId: string | null;
  onSeasonChange: (seasonId: string) => void;
}): React.JSX.Element {
  const { firebaseUser, loading: authLoading } = useAuthUser();
  const router = useRouter();
  const announce = useAnnounce();
  const [division, setDivision] = useState<Division | null>(null);
  // The divisions the header's picker offers: the ones this account leads, or every division
  // for an app developer. The picker shows only when there are two or more.
  const [divisionOptions, setDivisionOptions] = useState<AdminDivisionOption[]>([]);
  // Set by the access gate. The division listener waits for it, because the role decides
  // which divisions it lists.
  const [viewer, setViewer] = useState<AdminViewer | null>(null);
  const [players, setPlayers] = useState<User[]>([]);
  const [needsMergeForUserId, setNeedsMergeForUserId] = useState<string | null>(
    null,
  );
  // No control sets this yet; it stays in the link payload so the callable contract is unchanged.
  const [mergeSourceUserId, setMergeSourceUserId] = useState("");
  const [candidateMatches, setCandidateMatches] = useState<Match[]>([]);
  const [candidateMatchRefreshKey, setCandidateMatchRefreshKey] = useState(0);
  const [candidateMatchState, setCandidateMatchState] = useState<"loading" | "ready" | "error">("ready");
  const [selectedMatchIds, setSelectedMatchIds] = useState<string[]>([]);
  const [editEmail, setEditEmail] = useState("");
  const [editPhone, setEditPhone] = useState("");
  const [newDivisionName, setNewDivisionName] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [divisionAccessDenied, setDivisionAccessDenied] = useState(false);
  // Tracks whether the currently-displayed `error` was set by the division-listener effect
  // below, so a later successful snapshot only clears an error it owns and
  // `divisionAccessDenied` can never drift out of sync with `error` (every error-setting call
  // site goes through setPageError).
  const divisionListenerErrorRef = useRef(false);
  function setPageError(
    message: string,
    options?: { permissionDenied?: boolean; fromDivisionListener?: boolean },
  ) {
    setError(message);
    setDivisionAccessDenied(Boolean(options?.permissionDenied));
    divisionListenerErrorRef.current = Boolean(options?.fromDivisionListener);
  }
  const [repairMessage, setRepairMessage] = useState("");
  const [expandedPlayerId, setExpandedPlayerId] = useState<string | null>(null);
  const currentSeason = currentSeasonForDate();
  const {
    levels: divisionLevels,
    loading: loadingDivisionLevels,
    error: divisionLevelsError,
  } = useDivisionLevels(division?.id);
  const [levelName, setLevelName] = useState(formatDivisionLevelName("beginner", "singles"));
  const [levelSkill, setLevelSkill] = useState<DivisionSkillLevel>("beginner");
  const [levelMatchType, setLevelMatchType] = useState<DivisionMatchType>("singles");
  const [levelDescription, setLevelDescription] = useState("");
  const [levelFormOpen, setLevelFormOpen] = useState(false);
  const [levelMessage, setLevelMessage] = useState("");
  // The season is page-level context: every panel (roster, levels, scheduler, exports) reads it.
  // Any season id carries over from the previous division, even one outside the default
  // window, since an older season's data may exist here too.
  const [adminSeasonId, setAdminSeasonId] = useState(
    () => parseSeasonId(initialSeasonId)?.id ?? currentSeason.id,
  );
  // With no season picked yet, open on the division's current season once it loads.
  const seasonDefaulted = useRef(initialSeasonId !== null);
  useEffect(() => {
    if (seasonDefaulted.current || !division) return;
    seasonDefaulted.current = true;
    setAdminSeasonId(divisionCurrentSeason(division).id);
  }, [division]);
  const [viewAsUser, setViewAsUser] = useState(false);
  const [activeTab, setActiveTab] = useState<AdminTab>("roster");
  // The roster shows every player on the season, waitlisted included — leaving them out
  // rendered them as unassigned and let the next assignment quietly flip them to active.
  // The round-robin scheduler below keeps the active-only default on purpose.
  const {
    memberships: seasonMemberships,
    loading: loadingSeasonMemberships,
    error: seasonMembershipsError,
    retry: retrySeasonMemberships,
  } = useDivisionMemberships(division?.id, adminSeasonId, null, ROSTER_MEMBERSHIP_STATUSES);
  // Email and phone for rostered players whose private user doc this account can't read
  // (registered accounts active in another division). Leader-only, so it is fetched only once
  // the access gate has let this account in.
  const { contacts: memberContacts } = useDivisionMemberContacts(division?.id, viewer !== null);
  // Players move between divisions from one season to the next, so a player rostered only in
  // another season is not on this one: listing them here as unassigned is what put Fall-only
  // players on the Spring roster and the other way around.
  const {
    seasonsByUserId: rosteredSeasonsByUserId,
    loading: loadingRosteredSeasons,
    error: rosteredSeasonsError,
    retry: retryRosteredSeasons,
  } = useDivisionRosteredSeasons(division?.id);
  // Until both snapshots land, every player looks unassigned: the banner fired, rows went
  // amber, and an assignment made in that window wrote a waitlisted player back as active.
  const rosterReady = !loadingSeasonMemberships && !loadingRosteredSeasons;
  // A failed snapshot hands back an empty list, which is not a roster: it reads the same way,
  // every player unassigned. The Roster tab shows the error instead of the grid, the
  // unassigned banner and badge stay hidden, and level writes refuse to run until it loads.
  const rosterLoadError = seasonMembershipsError ?? rosteredSeasonsError;
  const retryRosterLoad = useCallback(() => {
    retrySeasonMemberships();
    retryRosteredSeasons();
  }, [retryRosteredSeasons, retrySeasonMemberships]);
  // Whether the signed-in account may use this page. The admin UI waits for the answer, so a
  // player who lands here sees a loading state, not the roster, before being redirected.
  const [accessChecked, setAccessChecked] = useState(false);
  const [csvMessage, setCsvMessage] = useState("");
  const [exportingType, setExportingType] = useState<"matches" | "rankings" | null>(null);
  const [openToolPanel, setOpenToolPanel] = useState<ToolPanel>(null);
  const [rrDivisionLevelId, setRrDivisionLevelId] = useState("");
  const [rrSelectedPlayerIds, setRrSelectedPlayerIds] = useState<string[]>([]);
  const [rrDoubleRoundRobin, setRrDoubleRoundRobin] = useState(false);
  const [rrIntervalDays, setRrIntervalDays] = useState(7);
  const [rrStartDate, setRrStartDate] = useState("");
  const [rrSeedByRankings, setRrSeedByRankings] = useState(true);
  const [rrClearExisting, setRrClearExisting] = useState(false);
  const [rrPreview, setRrPreview] = useState<RoundRobinMatchup[] | null>(null);
  const [rrMessage, setRrMessage] = useState("");
  const [rrFormError, setRrFormError] = useState("");
  const [rrDateError, setRrDateError] = useState("");
  const [rrConfirm, setRrConfirm] = useState<{ startAt: number } | null>(null);
  const [focusRequest, setFocusRequest] = useState<FocusTarget>(null);
  const reportsHeadingRef = useRef<HTMLHeadingElement>(null);
  const resultsHeadingRef = useRef<HTMLHeadingElement>(null);
  const rosterHeadingRef = useRef<HTMLHeadingElement>(null);
  const schedulerHeadingRef = useRef<HTMLHeadingElement>(null);
  const playoffsHeadingRef = useRef<HTMLHeadingElement>(null);
  const tabRefs = useRef<Record<AdminTab, HTMLButtonElement | null>>({
    roster: null,
    divisions: null,
    tools: null,
  });

  // The default window of seasons plus every season this division holds levels or roster
  // memberships for, so an older season's roster stays reachable, plus the selected season.
  const seasonOptions = useMemo(() => {
    const ids: string[] = [adminSeasonId];
    if (division?.activeSeasonId) ids.push(division.activeSeasonId);
    divisionLevels.forEach((level) => ids.push(level.seasonId));
    rosteredSeasonsByUserId.forEach((seasons) => seasons.forEach((id) => ids.push(id)));
    return seasonOptionsWithData(ids);
  }, [adminSeasonId, division?.activeSeasonId, divisionLevels, rosteredSeasonsByUserId]);
  const adminSeason =
    seasonOptions.find((season) => season.id === adminSeasonId) ?? currentSeason;
  const levelNameById = useMemo(
    () => new Map(divisionLevels.map((level) => [level.id, level.name] as const)),
    [divisionLevels],
  );
  const adminSeasonLevels = useMemo(
    () => divisionLevels.filter((level) => level.seasonId === adminSeasonId),
    [adminSeasonId, divisionLevels],
  );
  const levelById = useMemo(
    () => new Map(divisionLevels.map((level) => [level.id, level] as const)),
    [divisionLevels],
  );
  /** The match types this season has levels for: one roster select each. */
  const seasonMatchTypes = useMemo(() => matchTypesOfLevels(adminSeasonLevels), [adminSeasonLevels]);
  const matchTypeOfLevel = useCallback(
    (levelId: string): DivisionMatchType => divisionLevelMatchType(levelById.get(levelId)),
    [levelById],
  );
  // The generator pairs individuals, so it cannot fill a doubles level yet.
  // publishRoundRobinSchedule rejects doubles server-side; this disables the UI
  // so a leader learns that before building a preview.
  const rrSelectedLevelIsDoubles =
    adminSeasonLevels.find((level) => level.id === rrDivisionLevelId)?.matchType === "doubles";
  const {
    memberships: rrMemberships,
    error: rrMembershipsError,
    retry: retryRrMemberships,
  } = useDivisionMemberships(
    division?.id,
    adminSeasonId,
    rrDivisionLevelId || null,
  );
  const { rankings: rrRankings } = useRankings(division?.id ?? null, {
    seasonId: adminSeasonId,
    divisionLevelId: rrDivisionLevelId,
  });
  const rrNameById = useMemo(
    () => new Map(rrMemberships.map((m) => [m.userId, m.displayNameSnapshot] as const)),
    [rrMemberships],
  );
  const playoffs = usePlayoffAdmin({
    divisionId: division?.id ?? null,
    seasonId: adminSeasonId,
    levels: adminSeasonLevels,
  });
  const [resolvingReportId, setResolvingReportId] = useState<string | null>(null);
  const [reportErrors, setReportErrors] = useState<Record<string, string>>({});
  const [removeReportTarget, setRemoveReportTarget] = useState<MessageReport | null>(null);
  const { reports: messageReports } = useDivisionMessageReports(division?.id);
  const { matches: reportsAwaitingResolution } = useReportsAwaitingResolution(division?.id);
  const { matches: allPendingAppeals } = useAppealsAwaitingDecision(division?.id);
  // A reviewer who played in the match cannot decide its appeal, so it is not theirs to act on.
  const appealsAwaitingDecision = allPendingAppeals.filter(
    (m) => !firebaseUser || !isMatchParticipant(m, firebaseUser.uid),
  );
  const [lastLinkAction, setLastLinkAction] = useState<{
    sourceUserId?: string;
    targetUserId: string;
    matchIds: string[];
  } | null>(null);
  const [linkActionMessage, setLinkActionMessage] = useState<{
    targetUserId: string;
    message: string;
    kind: "link" | "contact";
  } | null>(null);
  const [lastContactAction, setLastContactAction] = useState<{
    targetUserId: string;
    previousEmail: string;
    previousPhone?: string;
  } | null>(null);

  // ---- Roster tab state -------------------------------------------------
  const [rosterSearch, setRosterSearch] = useState("");
  // The roster filters on a deferred copy, so the field keeps up with typing while the rows
  // catch up a beat behind on a large division.
  const deferredRosterSearch = useDeferredValue(rosterSearch);
  const [rosterFilter, setRosterFilter] = useState<string>("all");
  const [selectedPlayerIds, setSelectedPlayerIds] = useState<string[]>([]);
  const [bulkLevelId, setBulkLevelId] = useState("");
  // Level assignments already sent to the server but not yet reflected by the memberships
  // snapshot, keyed by `slotKey(userId, matchType)`. `null` means "pending unassign"; a
  // string is a pending level id.
  const [pendingLevels, setPendingLevels] = useState<Record<string, string | null>>({});
  // Rows whose single-row write is still in flight (drives the row spinner).
  const [savingRowIds, setSavingRowIds] = useState<string[]>([]);
  const [savedFlashIds, setSavedFlashIds] = useState<string[]>([]);
  const savedFlashTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const [rosterAlert, setRosterAlert] = useState<RosterAlert>(null);
  // What a row's level select shows while its choice settles (see LEVEL_COMMIT_DELAY_MS),
  // keyed by slot like `pendingLevels`.
  const [draftLevels, setDraftLevels] = useState<Record<string, string>>({});
  const draftTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  // Each pending draft's commit, so a season change can write it now instead of dropping it.
  const draftCommits = useRef<Record<string, (flushing: boolean) => void>>({});
  // `levelId` set: take the player out of that one level and leave their other registration.
  const [removeTarget, setRemoveTarget] = useState<
    { row: RosterRow; viaSelect: boolean; levelId?: string } | null
  >(null);
  // Players created here are prepended locally until the memberships snapshot catches up.
  const [pendingNewPlayers, setPendingNewPlayers] = useState<
    Array<{ userId: string; name: string; email: string; levelId: string }>
  >([]);
  const [addPlayerOpen, setAddPlayerOpen] = useState(false);
  const [addPlayerName, setAddPlayerName] = useState("");
  const [addPlayerEmail, setAddPlayerEmail] = useState("");
  const [addPlayerLevelId, setAddPlayerLevelId] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importLevelId, setImportLevelId] = useState("");

  const [editingPlayerId, setEditingPlayerId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editRole, setEditRole] = useState<'player' | 'division_leader'>('player');
  const [editStatus, setEditStatus] = useState<'active' | 'waitlisted'>('active');
  // The detail form's level for each match type; "" is no level of that type.
  const [editLevelIds, setEditLevelIds] = useState<Partial<Record<DivisionMatchType, string>>>({});
  // What the detail form held when it opened (or was last saved), for the discard guard.
  const [detailBaseline, setDetailBaseline] = useState({
    name: "",
    email: "",
    phone: "",
    role: "player",
    status: "active",
    levelIds: {} as Partial<Record<DivisionMatchType, string>>,
  });
  const [authDebug, setAuthDebug] = useState<{
    uid: string;
    email: string;
    roleClaim?: unknown;
  } | null>(null);

  const divisionLevelsPermissionHint = useMemo(() => {
    if (divisionLevelsError?.code !== "permission-denied") return null;
    return DIVISION_ACCESS_HINTS;
  }, [divisionLevelsError?.code]);

  const flashSaved = useCallback((userId: string) => {
    setSavedFlashIds((current) =>
      current.includes(userId) ? current : [...current, userId],
    );
    clearTimeout(savedFlashTimers.current[userId]);
    savedFlashTimers.current[userId] = setTimeout(() => {
      delete savedFlashTimers.current[userId];
      setSavedFlashIds((current) => current.filter((id) => id !== userId));
    }, SAVED_FLASH_MS);
  }, []);

  useEffect(() => {
    const timers = savedFlashTimers.current;
    const drafts = draftTimers.current;
    return () => {
      Object.values(timers).forEach((timer) => clearTimeout(timer));
      Object.values(drafts).forEach((timer) => clearTimeout(timer));
    };
  }, []);

  const clearDraftLevel = useCallback((key: string) => {
    clearTimeout(draftTimers.current[key]);
    delete draftTimers.current[key];
    delete draftCommits.current[key];
    setDraftLevels((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);

  // Changing the season resets the roster's filter, search, and selection.
  useEffect(() => {
    setRosterFilter("all");
    setRosterSearch("");
    setSelectedPlayerIds([]);
    setPendingLevels({});
    setPendingNewPlayers([]);
    setExpandedPlayerId(null);
    setAddPlayerOpen(false);
    setRosterAlert(null);
    Object.values(draftTimers.current).forEach((timer) => clearTimeout(timer));
    draftTimers.current = {};
    draftCommits.current = {};
    setDraftLevels({});
  }, [adminSeasonId]);

  // Drop an optimistic override as soon as the memberships snapshot reports the same value,
  // so a stale pending entry can never mask a change made from another device.
  useEffect(() => {
    setPendingLevels((current) => {
      const entries = Object.entries(current);
      if (entries.length === 0) return current;
      const settled = entries.filter(([key, pending]) => {
        const [userId, matchType] = key.split("|") as [string, DivisionMatchType];
        const snapshotLevel =
          levelIdsByMatchType(
            seasonMemberships.filter((m) => m.userId === userId),
            levelById,
          )[matchType] ?? null;
        return (pending ?? null) === snapshotLevel;
      });
      if (settled.length === 0) return current;
      const next = { ...current };
      settled.forEach(([key]) => delete next[key]);
      return next;
    });
  }, [levelById, seasonMemberships]);

  useEffect(() => {
    if (addPlayerLevelId && adminSeasonLevels.some((level) => level.id === addPlayerLevelId)) return;
    setAddPlayerLevelId(adminSeasonLevels[0]?.id ?? "");
  }, [adminSeasonLevels, addPlayerLevelId]);

  useEffect(() => {
    if (importLevelId && adminSeasonLevels.some((level) => level.id === importLevelId)) return;
    setImportLevelId(adminSeasonLevels[0]?.id ?? "");
  }, [adminSeasonLevels, importLevelId]);

  useEffect(() => {
    if (bulkLevelId && adminSeasonLevels.some((level) => level.id === bulkLevelId)) return;
    setBulkLevelId(adminSeasonLevels[0]?.id ?? "");
  }, [adminSeasonLevels, bulkLevelId]);

  useEffect(() => {
    if (adminSeasonLevels.length === 0) {
      setRrDivisionLevelId("");
      return;
    }
    if (!adminSeasonLevels.some((level) => level.id === rrDivisionLevelId)) {
      setRrDivisionLevelId(adminSeasonLevels[0].id);
    }
  }, [adminSeasonLevels, rrDivisionLevelId]);

  useEffect(() => {
    setRrSelectedPlayerIds(rrMemberships.map((m) => m.userId));
    setRrPreview(null);
  }, [rrMemberships]);

  // Move focus to the section a shortcut opened, once it has rendered.
  useEffect(() => {
    if (!focusRequest) return;
    const target = {
      reports: reportsHeadingRef,
      results: resultsHeadingRef,
      roster: rosterHeadingRef,
      scheduler: schedulerHeadingRef,
      playoffs: playoffsHeadingRef,
    }[focusRequest].current;
    if (!target) return;
    target.focus();
    target.scrollIntoView({ block: "start" });
    setFocusRequest(null);
  }, [focusRequest, activeTab, openToolPanel]);

  // Gate: redirect players who are not leaders/admins away from this page.
  useEffect(() => {
    if (!firebaseUser) {
      if (!authLoading) setAccessChecked(true);
      return;
    }
    let cancelled = false;
    getDoc(userDoc(firebaseUser.uid))
      .then((snap) => {
        if (cancelled) return;
        const role = snap.data()?.role as string | undefined;
        if (!isPrivilegedRole(role)) {
          router.replace('/dashboard');
          return;
        }
        const divisionId = snap.data()?.divisionId;
        setViewer({
          role,
          divisionId: typeof divisionId === "string" && divisionId.trim() ? divisionId : null,
        });
        setAccessChecked(true);
      })
      .catch(() => {
        // The role read failing is not a reason to lock a leader out: the Firestore rules
        // still decide what loads, and any denial is reported below. Without a role the
        // page lists only the divisions this account leads.
        if (cancelled) return;
        setViewer({ role: null, divisionId: null });
        setAccessChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [authLoading, firebaseUser, router]);

  useEffect(() => {
    let cancelled = false;
    if (!firebaseUser) {
      setAuthDebug(null);
      return;
    }
    firebaseUser.getIdTokenResult()
      .then((token) => {
        if (cancelled) return;
        setAuthDebug({
          uid: firebaseUser.uid,
          email: firebaseUser.email ?? "(no email on auth user)",
          roleClaim: token.claims.role,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setAuthDebug({
          uid: firebaseUser.uid,
          email: firebaseUser.email ?? "(no email on auth user)",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [firebaseUser]);

  // Resolve the division context for leaders and admins.
  useEffect(() => {
    if (!firebaseUser) {
      setDivision(null);
      setDivisionOptions([]);
      setPlayers([]);
      setLoading(false);
      setPageError("");
      return;
    }
    // Wait for the remembered division to be read, so a multi-division leader's page never
    // starts loading one division's roster only to replace it with another's. Wait for the
    // role too: it decides which divisions are listed.
    if (!selectionReady || !viewer) return;
    const uid = firebaseUser.uid;
    // App developers (and admins) see every division, active or not, whether or not they lead
    // or play in it; the rules' isAdmin() lets them read all of them. Everyone else lists the
    // divisions they lead, which are the only ones the admin callables let them manage.
    const seesAllDivisions = isAdminRole(viewer.role);
    const divisionsQuery = seesAllDivisions
      ? query(divisionsCol())
      : query(divisionsCol(), where("leaderIds", "array-contains", uid));
    let activeId = 0;
    // undefined = not yet resolved; distinguishes "first resolution" from "resolved to no division".
    let previousDivisionId: string | null | undefined;

    const unsubscribe = onSnapshot(
      divisionsQuery,
      async (divisionsSnap) => {
        // Prevent older async snapshot work from overwriting state after a newer snapshot arrives.
        const currentId = ++activeId;
        let div: Division | null = null;

        if (!divisionsSnap.empty) {
          const listed = divisionsSnap.docs
            .map((d) => ({ id: d.id, ...(d.data() as Omit<Division, "id">) }))
            .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "") || a.id.localeCompare(b.id));
          // The demo league sits in its own group at the end, apart from the real divisions,
          // unless the account actually leads or plays in it.
          const relationOf = (d: Division): AdminDivisionRelation =>
            (d.leaderIds ?? []).includes(uid)
              ? "leader"
              : (d.playerIds ?? []).includes(uid) || d.id === viewer.divisionId
                ? "player"
                : d.isDemo === true
                  ? "demo"
                  : "other";
          setDivisionOptions(
            listed.map((d) => ({ id: d.id, name: d.name || "Untitled division", relation: relationOf(d) })),
          );
          // The chosen division when this account may still open it; otherwise one it leads,
          // then its own active division, then the first by name.
          div =
            listed.find((d) => d.id === preferredDivisionId) ??
            listed.find((d) => relationOf(d) === "leader") ??
            listed.find((d) => d.id === viewer.divisionId) ??
            listed.find((d) => relationOf(d) !== "demo") ??
            listed[0];
        } else {
          setDivisionOptions([]);
          const profileSnap = await getDoc(userDoc(firebaseUser.uid));
          const profileDivisionId = profileSnap.data()?.divisionId;
          if (typeof profileDivisionId === "string" && profileDivisionId.trim()) {
            const divisionSnap = await getDoc(divisionDoc(profileDivisionId));
            if (divisionSnap.exists()) {
              div = {
                id: divisionSnap.id,
                ...(divisionSnap.data() as Omit<Division, "id">),
              };
            }
          }
        }

        if (currentId !== activeId) return;

        // Only flash "Loading…" and clear the roster when the resolved division actually
        // changes. Re-fires of the same division (e.g. from this admin's own edits) should
        // refresh players/rankings in place without blanking the whole panel.
        const divisionChanged = (div?.id ?? null) !== previousDivisionId;
        previousDivisionId = div?.id ?? null;
        if (divisionChanged) {
          setLoading(true);
          setPlayers([]);
        }

        setDivision(div);
        // A successful snapshot only proves the *listener itself* is healthy; only clear an
        // error/hint that this same listener previously set.
        if (divisionListenerErrorRef.current) {
          setPageError("");
        }
        if (div) {
          const [divisionMemberProfiles, divisionProfileSnap, rankingSnap] =
            await Promise.all([
              div.playerIds.length
                ? Promise.all(div.playerIds.map((id) => readableUserDoc(id)))
                : Promise.resolve([]),
              getDocs(query(usersCol(), where("divisionId", "==", div.id))),
              getDocs(rankingsCol(div.id)),
            ]);
          const rankingFallbacks = rankingSnap.docs.map((d) => {
            const data = d.data() as PlayerRanking;
            return { ...data, userId: data.userId || d.id };
          });
          const byId = new Map<string, User>();
          const addProfile = (id: string, data: Omit<User, "id">) => {
            byId.set(id, { id, ...data });
          };
          divisionMemberProfiles.forEach((d) => {
            if (d?.exists()) addProfile(d.id, d.data() as Omit<User, "id">);
          });
          divisionProfileSnap.docs.forEach((d) =>
            addProfile(d.id, d.data() as Omit<User, "id">),
          );
          // Players whose active division is another one: their private user document is
          // closed to this division's leaders, but their profile is readable to anyone who
          // shares a division with them (profiles.divisionIds). Without this, an unassigned
          // player or one returning from an earlier season was missing from the roster.
          const unreadable = div.playerIds.filter((id) => !byId.has(id));
          const sharedProfiles = await Promise.all(
            unreadable.map((id) => getDoc(profileDoc(id)).catch(() => null)),
          );
          sharedProfiles.forEach((snap) => {
            if (!snap?.exists() || byId.has(snap.id)) return;
            const profile = snap.data();
            byId.set(snap.id, {
              id: snap.id,
              displayName: profile.displayName ?? "Player",
              email: profile.contactEmail ?? "",
              phone: profile.contactPhone,
              contactPreferences: { allowEmail: !!profile.contactEmail, allowSMS: !!profile.contactPhone, allowInApp: true },
              divisionId: profile.divisionId,
              role: profile.role ?? "player",
              fcmTokens: [],
              tipsEnabled: true,
              isRegistered: true,
              createdAt: 0,
              updatedAt: typeof profile.updatedAt === "number" ? profile.updatedAt : 0,
            });
          });
          rankingFallbacks.forEach((ranking) => {
            if (byId.has(ranking.userId)) return;
            byId.set(ranking.userId, {
              id: ranking.userId,
              displayName: ranking.displayName,
              email: "",
              contactPreferences: {
                allowEmail: false,
                allowSMS: false,
                allowInApp: true,
              },
              divisionId: div.id,
              role: "player",
              fcmTokens: [],
              tipsEnabled: true,
              isRegistered: false,
              inviteStatus: "none",
              createdAt: ranking.updatedAt ?? 0,
              updatedAt: ranking.updatedAt ?? 0,
            });
          });

          if (currentId !== activeId) return;

          setPlayers(
            [...byId.values()].sort((a, b) =>
              a.displayName.localeCompare(b.displayName),
            ),
          );
        } else {
          setPlayers([]);
        }
        setLoading(false);
      },
      (snapshotError) => {
        activeId++;
        // Surface Firestore rule denials in the UI instead of leaving an uncaught listener error in DevTools.
        setDivision(null);
        setDivisionOptions([]);
        setPlayers([]);
        const isPermissionDenied = snapshotError.code === "permission-denied";
        setPageError(
          isPermissionDenied
            ? "Couldn't load your division. Confirm your signed-in account is a division leader or app admin."
            : describeError(snapshotError, "Couldn't load your division. Refresh the page to try again."),
          { permissionDenied: isPermissionDenied, fromDivisionListener: true },
        );
        setLoading(false);
      },
    );

    return () => {
      // Invalidate any in-flight async work from this effect instance so it can't
      // call setState after the component unmounts or the effect re-runs.
      activeId++;
      unsubscribe();
    };
  }, [firebaseUser, preferredDivisionId, selectionReady, viewer]);

  // ---- Division creation -------------------------------------------------
  const createDivisionAction = useAsyncAction(
    async () => {
      if (!firebaseUser || !newDivisionName.trim()) return "";
      const name = newDivisionName.trim();
      await createDivisionShared(name, firebaseUser.uid, {
        displayName: firebaseUser.displayName ?? undefined,
        email: firebaseUser.email ?? undefined,
      });
      setNewDivisionName("");
      return name;
    },
    {
      successMessage: (name) => (name ? `${name} created. Loading its admin tools.` : ""),
      errorMessage: "Couldn't create the division. Try again.",
    },
  );

  // ---- Player detail: link matches, contact, undo ------------------------
  const linkMatches = useAsyncAction(
    async () => {
      if (!division || !needsMergeForUserId || selectedMatchIds.length === 0) return null;
      const updatedMatches = await mergeDivisionPlayerRecords(
        division.id,
        needsMergeForUserId,
        {
          sourceUserId: mergeSourceUserId || undefined,
          matchIds: selectedMatchIds,
          targetEmail: editEmail.trim() || undefined,
        },
      );
      const message = `Linked ${plural(updatedMatches, "recorded match", "recorded matches")} and refreshed rankings.`;
      setLinkActionMessage({ targetUserId: needsMergeForUserId, message, kind: "link" });
      setLastLinkAction({
        sourceUserId: mergeSourceUserId || undefined,
        targetUserId: needsMergeForUserId,
        matchIds: [...selectedMatchIds],
      });
      setCandidateMatchRefreshKey((key) => key + 1);
      setSelectedMatchIds([]);
      setMergeSourceUserId("");
      return message;
    },
    {
      successMessage: (message) => message ?? "",
      toastSuccess: false,
      errorMessage: "Couldn't link those matches. Try again.",
    },
  );

  const updateContact = useAsyncAction(
    async () => {
      if (!division || !needsMergeForUserId || !editEmail.trim()) return false;
      await updateDivisionPlayerEmailShared(
        division.id,
        needsMergeForUserId,
        editEmail,
        editPhone,
      );
      const previousPlayer = players.find((player) => player.id === needsMergeForUserId);
      setLastContactAction({
        targetUserId: needsMergeForUserId,
        previousEmail: previousPlayer?.email ?? "",
        previousPhone: previousPlayer?.phone,
      });
      setLinkActionMessage({
        targetUserId: needsMergeForUserId,
        message: "Contact details updated.",
        kind: "contact",
      });
      setDetailBaseline((current) => ({ ...current, email: editEmail, phone: editPhone }));
      return true;
    },
    {
      successMessage: (done) => (done ? "Contact details updated." : ""),
      toastSuccess: false,
      errorMessage: "Couldn't update the contact details. Try again.",
    },
  );

  const undoLink = useAsyncAction(
    async () => {
      if (!division || !lastLinkAction?.sourceUserId) return null;
      const reverted = await mergeDivisionPlayerRecords(
        division.id,
        lastLinkAction.sourceUserId,
        {
          sourceUserId: lastLinkAction.targetUserId,
          matchIds: lastLinkAction.matchIds,
        },
      );
      const message = `Undo complete. Unlinked ${plural(reverted, "match", "matches")}.`;
      setLinkActionMessage({
        targetUserId: lastLinkAction.sourceUserId,
        message,
        kind: "link",
      });
      setLastLinkAction(null);
      return message;
    },
    {
      successMessage: (message) => message ?? "",
      toastSuccess: false,
      errorMessage: "Couldn't undo the last link. Try again.",
    },
  );

  const undoContact = useAsyncAction(
    async () => {
      if (!division || !lastContactAction || !lastContactAction.previousEmail) return false;
      await updateDivisionPlayerEmailShared(
        division.id,
        lastContactAction.targetUserId,
        lastContactAction.previousEmail,
        lastContactAction.previousPhone,
      );
      setEditEmail(lastContactAction.previousEmail);
      setEditPhone(lastContactAction.previousPhone ?? "");
      setDetailBaseline((current) => ({
        ...current,
        email: lastContactAction.previousEmail,
        phone: lastContactAction.previousPhone ?? "",
      }));
      setLinkActionMessage({
        targetUserId: lastContactAction.targetUserId,
        message: "Undo complete. The previous contact details are back.",
        kind: "contact",
      });
      setLastContactAction(null);
      return true;
    },
    {
      successMessage: (done) => (done ? "Previous contact details restored." : ""),
      toastSuccess: false,
      errorMessage: "Couldn't undo the contact change. Try again.",
    },
  );

  // Adds or removes a leader at once, apart from the detail form's Save: it changes who can
  // manage the division, not this season's roster.
  const changeLeader = useAsyncAction(
    async (userId: string, leader: boolean) => {
      if (!division) return "";
      await setDivisionLeader({ divisionId: division.id, userId, leader });
      const role = leader ? "division_leader" : "player";
      setEditRole(role);
      setDetailBaseline((baseline) => ({ ...baseline, role }));
      return leader ? "Made a leader of this division." : "No longer a leader of this division.";
    },
    {
      successMessage: (message) => message,
      errorMessage: "Couldn't change who leads this division. Try again.",
    },
  );

  const savePlayer = useAsyncAction(
    async () => {
      const chosenLevelIds = DIVISION_MATCH_TYPES.map((type) => editLevelIds[type]).filter(
        (id): id is string => !!id,
      );
      if (!division || !editingPlayerId || !editName.trim() || chosenLevelIds.length === 0) return "";
      // The status field was filled from a membership the failed snapshot never delivered.
      if (rosterLoadError) throw new Error(ROSTER_UNAVAILABLE_MESSAGE);
      const savedId = editingPlayerId;
      // One write per level the player keeps (each moves within its match type and carries the
      // name, role, and status), then the removal of any level the form cleared.
      for (const levelId of chosenLevelIds) {
        await upsertDivisionMembership({
          divisionId: division.id,
          seasonId: adminSeasonId,
          divisionLevelId: levelId,
          userId: savedId,
          name: editName.trim(),
          email: editEmail.trim() || undefined,
          phone: editPhone.trim() || undefined,
          role: editRole,
          status: editStatus,
        });
      }
      for (const type of DIVISION_MATCH_TYPES) {
        const cleared = detailBaseline.levelIds[type];
        if (cleared && !editLevelIds[type]) {
          await removeDivisionMembership({
            divisionId: division.id,
            seasonId: adminSeasonId,
            userId: savedId,
            divisionLevelId: cleared,
          });
        }
      }
      setExpandedPlayerId(null);
      setEditingPlayerId(null);
      flashSaved(savedId);
      return editName.trim();
    },
    {
      successMessage: (name) => (name ? `${name} saved.` : ""),
      errorMessage: "Couldn't save this player. Try again.",
    },
  );

  const detailBusy =
    savePlayer.pending ||
    linkMatches.pending ||
    updateContact.pending ||
    undoLink.pending ||
    undoContact.pending;

  useEffect(() => {
    let cancelled = false;
    async function loadCandidateMatches() {
      if (!division?.id || !needsMergeForUserId) {
        setCandidateMatches([]);
        setSelectedMatchIds([]);
        setCandidateMatchState("ready");
        return;
      }
      setCandidateMatchState("loading");
      const snap = await getDocs(
        query(matchesCol(), where("divisionId", "==", division.id)),
      );
      if (cancelled) return;
      const matches = snap.docs
        .map((d) => ({ id: d.id, ...(d.data() as Omit<Match, "id">) }))
        .filter((match) => {
          if (match.status !== "completed") return false;
          const attachedPlayerIds = new Set(
            (Array.isArray(match.playerIds) ? match.playerIds : []).filter(
              (id) => id && id !== "guest",
            ),
          );
          return (
            !attachedPlayerIds.has(needsMergeForUserId) &&
            attachedPlayerIds.size < 2
          );
        })
        .sort(
          (a, b) =>
            (b.completedAt ?? b.createdAt ?? 0) -
            (a.completedAt ?? a.createdAt ?? 0),
        );
      setCandidateMatches(matches);
      setSelectedMatchIds([]);
      setCandidateMatchState("ready");
    }
    loadCandidateMatches().catch(() => {
      if (cancelled) return;
      setCandidateMatches([]);
      setCandidateMatchState("error");
    });
    return () => {
      cancelled = true;
    };
  }, [division?.id, needsMergeForUserId, candidateMatchRefreshKey]);

  // ---- Division levels ----------------------------------------------------
  const levelFormDefaultName = formatDivisionLevelName(levelSkill, levelMatchType);
  const levelFormDirty = levelDescription.trim().length > 0 || levelName !== levelFormDefaultName;
  // Two levels with one name are indistinguishable in every roster and scheduler select.
  const levelNameTaken = adminSeasonLevels.some(
    (level) => normalizedName(level.name) === normalizedName(levelName),
  );

  function openLevelForm() {
    setLevelSkill("beginner");
    setLevelMatchType("singles");
    setLevelName(formatDivisionLevelName("beginner", "singles"));
    setLevelDescription("");
    saveLevel.reset();
    setLevelFormOpen(true);
  }

  const saveLevel = useAsyncAction(
    async () => {
      if (!division || !levelName.trim()) return "";
      const savedName = levelName.trim();
      await upsertDivisionLevel({
        divisionId: division.id,
        seasonId: adminSeason.id,
        year: adminSeason.year,
        seasonHalf: adminSeason.half,
        name: levelName,
        skillLevel: levelSkill,
        matchType: levelMatchType,
        description: levelDescription,
        rankingsEnabled: true,
        active: true,
        sortOrder: divisionLevels.length + 1,
      });
      setLevelDescription("");
      setLevelFormOpen(false);
      setLevelMessage(
        `${savedName} added to ${adminSeason.name}. You can now assign players to it, schedule it, and export it.`,
      );
      return savedName;
    },
    {
      successMessage: (name) => (name ? `${name} added to ${adminSeason.name}.` : ""),
      toastSuccess: false,
      errorMessage: "Couldn't save the division level. Try again.",
    },
  );

  // ---- Invite code (read-only) ---------------------------------------------
  const [codeCopied, setCodeCopied] = useState(false);
  const copyInviteCode = useAsyncAction(
    async () => {
      if (!division?.inviteCode) return;
      await navigator.clipboard.writeText(division.inviteCode);
      setCodeCopied(true);
      window.setTimeout(() => setCodeCopied(false), SAVED_FLASH_MS);
    },
    {
      successMessage: "Copied. Invite code is on your clipboard.",
      mapError: () => "Couldn't copy the code. Select it and copy it yourself.",
    },
  );

  // ---- Tools ---------------------------------------------------------------
  const exportCsv = useAsyncAction(
    async (exportType: "matches" | "rankings") => {
      if (!division) return "";
      setCsvMessage("");
      const result = await exportDivisionCsv({
        divisionId: division.id,
        exportType,
        seasonId: adminSeasonId,
      });
      const blob = new Blob([result.csv], { type: result.contentType });
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = result.filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(href);
      const message = `Downloaded ${result.filename}: ${plural(result.rowCount, `${exportType === "matches" ? "match" : "ranking"} row`, `${exportType === "matches" ? "match" : "ranking"} rows`)}.`;
      setCsvMessage(message);
      return message;
    },
    {
      successMessage: (message) => message,
      toastSuccess: false,
      errorMessage: "Couldn't export the CSV. Try again.",
      onSuccess: () => setExportingType(null),
    },
  );

  function runExport(exportType: "matches" | "rankings") {
    if (exportCsv.pending) return;
    setExportingType(exportType);
    void exportCsv.run(exportType);
  }

  function toggleRrPlayer(userId: string) {
    setRrPreview(null);
    setRrSelectedPlayerIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );
  }

  function handleRrGeneratePreview() {
    setRrMessage("");
    if (rrSelectedLevelIsDoubles) {
      setRrFormError(
        "Round-robin scheduling isn't available for doubles levels yet. Create doubles matches from the Matches page instead.",
      );
      return;
    }
    if (rrSelectedPlayerIds.length < 2) {
      setRrFormError("Choose at least 2 players to build a schedule.");
      return;
    }
    setRrFormError("");
    setRrPreview(
      previewRoundRobinSchedule({
        playerIds: rrSelectedPlayerIds,
        doubleRoundRobin: rrDoubleRoundRobin,
        seedByRankings: rrSeedByRankings,
        rankings: rrRankings,
      }),
    );
  }

  // Same arithmetic the publish callable uses, so the preview's dates match what it creates.
  const rrPreviewStartAt = /^\d{4}-\d{2}-\d{2}$/.test(rrStartDate)
    ? Date.parse(`${rrStartDate}T18:00:00`) || null
    : null;

  /** Validates the start date, then asks for confirmation before anything is written. */
  function requestRrPublish() {
    if (!division || !adminSeasonId || !rrDivisionLevelId || !rrPreview) return;
    if (rrSelectedLevelIsDoubles) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rrStartDate)) {
      setRrDateError("Choose the date round 1 starts.");
      document.getElementById("rr-start-date")?.focus();
      return;
    }
    const startAt = Date.parse(`${rrStartDate}T18:00:00`);
    if (!startAt || Number.isNaN(startAt)) {
      setRrDateError("That date isn't valid. Choose it again.");
      document.getElementById("rr-start-date")?.focus();
      return;
    }
    setRrDateError("");
    setRrConfirm({ startAt });
  }

  async function confirmRrPublish() {
    if (!division || !rrConfirm || !rrPreview) return;
    const level = adminSeasonLevels.find((l) => l.id === rrDivisionLevelId);
    const result = await publishRoundRobinSchedule({
      divisionId: division.id,
      seasonId: adminSeasonId,
      divisionLevelId: rrDivisionLevelId,
      matchType: level?.matchType,
      playerIds: rrSelectedPlayerIds,
      doubleRoundRobin: rrDoubleRoundRobin,
      startAt: rrConfirm.startAt,
      intervalDays: rrIntervalDays,
      clearExisting: rrClearExisting,
    });
    setRrConfirm(null);
    setRrPreview(null);
    const message = `Published ${plural(result.matchesCreated, "match", "matches")} across ${plural(result.roundsCreated, "round", "rounds")}${level ? ` in ${level.name}` : ""}.`;
    setRrMessage(message);
    announce(message, { toast: true });
  }

  async function dismissReport(report: MessageReport) {
    if (!firebaseUser || resolvingReportId) return;
    setResolvingReportId(report.id);
    setReportErrors((current) => {
      const next = { ...current };
      delete next[report.id];
      return next;
    });
    try {
      await resolveMessageReport(report, firebaseUser.uid, "dismiss");
      announce(`Report on ${report.messageSenderName}'s message dismissed. The message stays.`, { toast: true });
    } catch (e) {
      setReportErrors((current) => ({
        ...current,
        [report.id]: describeError(e, "Couldn't dismiss this report. Try again."),
      }));
    } finally {
      setResolvingReportId(null);
    }
  }

  async function confirmRemoveReportedMessage() {
    if (!firebaseUser || !removeReportTarget) return;
    const report = removeReportTarget;
    setResolvingReportId(report.id);
    try {
      await resolveMessageReport(report, firebaseUser.uid, "remove");
      setRemoveReportTarget(null);
      announce(`${report.messageSenderName}'s message removed and the report resolved.`, { toast: true });
    } finally {
      setResolvingReportId(null);
    }
  }

  const repairRankings = useAsyncAction(
    async () => {
      if (!division) return "";
      setRepairMessage("");
      const response = (await recalculateDivisionRankings(
        division.id,
        true,
      )) as {
        result?: {
          countedMatches?: number;
          guestMatchesSkipped?: number;
          matchesNormalized?: number;
          rankingsWritten?: number;
          rankingsDeleted?: number;
        };
      };
      const result = response.result;
      const message = result
        ? `Rankings rebuilt. Counted ${plural(result.countedMatches ?? 0, "match", "matches")} and left out ${plural(result.guestMatchesSkipped ?? 0, "guest match", "guest matches")}. Updated ${plural(result.rankingsWritten ?? 0, "ranking row", "ranking rows")} and removed ${plural(result.rankingsDeleted ?? 0, "stale row", "stale rows")}. Brought ${plural(result.matchesNormalized ?? 0, "historic match", "historic matches")} up to the current format.`
        : "Rankings rebuilt.";
      setRepairMessage(message);
      return message;
    },
    {
      successMessage: "Rankings rebuilt.",
      errorMessage: "Couldn't rebuild the rankings. Try again.",
    },
  );

  // ---- Roster derivation ------------------------------------------------
  const playerById = useMemo(
    () => new Map(players.map((player) => [player.id, player] as const)),
    [players],
  );
  // One row per player, never one row per document, holding at most one membership per match
  // type. A player in a singles and a doubles level is one row with two levels. Two live
  // memberships of one match type (legacy data; the server archives the older one on every
  // write path) keep only the newest, so the player never renders twice under one React key.
  const membershipsByUserId = useMemo(() => {
    const byUser = new Map<string, DivisionMembership[]>();
    seasonMemberships.forEach((membership) => {
      byUser.set(membership.userId, [...(byUser.get(membership.userId) ?? []), membership]);
    });
    const kept = new Map<string, DivisionMembership[]>();
    byUser.forEach((memberships, userId) => {
      const bySlot = levelIdsByMatchType(memberships, levelById);
      const ordered = DIVISION_MATCH_TYPES
        .map((type) => {
          const levelId = bySlot[type];
          const candidates = memberships.filter((m) => m.divisionLevelId === levelId);
          return candidates.sort((a, b) => timestampMillis(b.updatedAt) - timestampMillis(a.updatedAt))[0];
        })
        .filter((m): m is DivisionMembership => !!m);
      if (ordered.length > 0) kept.set(userId, ordered);
    });
    return kept;
  }, [levelById, seasonMemberships]);

  const rosterRows: RosterRow[] = useMemo(() => {
    const membershipRows: RosterRow[] = [...membershipsByUserId.entries()].map(([userId, memberships]) => {
      const membership = memberships[0];
      return {
        membership,
        memberships,
        player: playerById.get(userId) ?? ({
          id: userId,
          displayName: membership.displayNameSnapshot,
          email: memberContacts.get(userId)?.email ?? "",
          phone: memberContacts.get(userId)?.phone,
          contactPreferences: { allowEmail: true, allowSMS: true, allowInApp: true },
          divisionId: membership.divisionId,
          role: membership.role === "division_leader" ? "division_leader" : "player",
          fcmTokens: [],
          tipsEnabled: true,
          createdAt: membership.createdAt,
          updatedAt: membership.updatedAt,
        } satisfies User),
      };
    });
    // Division players with no membership this season are unassigned only when they hold none
    // in any season; the rest belong to other seasons and are listed under their own filter.
    const legacyRows: RosterRow[] = players
      .filter(
        (player) =>
          !membershipsByUserId.has(player.id) && !(rosteredSeasonsByUserId.get(player.id)?.size),
      )
      .map((player) => ({ player, membership: null, memberships: [] }));
    const known = new Set([
      ...membershipRows.map((row) => row.player.id),
      ...legacyRows.map((row) => row.player.id),
      ...rosteredSeasonsByUserId.keys(),
    ]);
    // Players added in this session sit at the top until the snapshot includes them.
    const optimisticRows: RosterRow[] = pendingNewPlayers
      .filter((entry) => !known.has(entry.userId))
      .map((entry) => ({
        membership: null,
        memberships: [],
        player: {
          id: entry.userId,
          displayName: entry.name,
          email: entry.email,
          contactPreferences: { allowEmail: true, allowSMS: false, allowInApp: true },
          divisionId: division?.id ?? "",
          role: "player",
          fcmTokens: [],
          tipsEnabled: true,
          isRegistered: false,
          inviteStatus: "none",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } satisfies User,
      }));
    return [...optimisticRows, ...membershipRows, ...legacyRows];
  }, [division?.id, memberContacts, membershipsByUserId, pendingNewPlayers, playerById, players, rosteredSeasonsByUserId]);

  /** Division players rostered in another season but not this one, offered for carrying over. */
  const otherSeasonRows: RosterRow[] = useMemo(() => {
    const onRoster = new Set(rosterRows.map((row) => row.player.id));
    return players
      .filter((player) => !onRoster.has(player.id) && rosteredSeasonsByUserId.get(player.id)?.size)
      .map((player) => ({ player, membership: null, memberships: [] }));
  }, [players, rosterRows, rosteredSeasonsByUserId]);

  const otherSeasonIds = useMemo(
    () => new Set(otherSeasonRows.map((row) => row.player.id)),
    [otherSeasonRows],
  );

  /** The seasons an other-season row is rostered in, by name. */
  function otherSeasonNames(userId: string): string {
    return [...(rosteredSeasonsByUserId.get(userId) ?? [])].sort().map(seasonNameFromId).join(", ");
  }

  /**
   * The level a row should display for one match type: a pending write wins over the
   * snapshot; "" means no level of that type.
   */
  const effectiveSlotLevelId = useCallback(
    (row: RosterRow, matchType: DivisionMatchType): string => {
      const pending = pendingLevels[slotKey(row.player.id, matchType)];
      if (pending !== undefined) return pending ?? "";
      const membership = row.memberships.find(
        (m) => divisionLevelMatchType(levelById.get(m.divisionLevelId)) === matchType,
      );
      if (membership) return membership.divisionLevelId;
      const optimisticNew = pendingNewPlayers.find((entry) => entry.userId === row.player.id);
      if (row.memberships.length === 0 && optimisticNew && matchTypeOfLevel(optimisticNew.levelId) === matchType) {
        return optimisticNew.levelId;
      }
      return "";
    },
    [levelById, matchTypeOfLevel, pendingLevels, pendingNewPlayers],
  );

  /** Every level a row is in this season (after pending writes); empty means unassigned. */
  const effectiveLevelIds = useCallback(
    (row: RosterRow): string[] =>
      DIVISION_MATCH_TYPES.map((type) => effectiveSlotLevelId(row, type)).filter(Boolean),
    [effectiveSlotLevelId],
  );

  const unassignedCount = useMemo(
    () => rosterRows.filter((row) => effectiveLevelIds(row).length === 0).length,
    [effectiveLevelIds, rosterRows],
  );

  const countByLevelId = useMemo(() => {
    const counts = new Map<string, number>();
    rosterRows.forEach((row) => {
      effectiveLevelIds(row).forEach((levelId) => {
        counts.set(levelId, (counts.get(levelId) ?? 0) + 1);
      });
    });
    return counts;
  }, [effectiveLevelIds, rosterRows]);

  const visibleRows = useMemo(() => {
    const term = deferredRosterSearch.trim().toLowerCase();
    if (rosterFilter === OTHER_SEASONS_FILTER) {
      return otherSeasonRows.filter(
        (row) =>
          !term ||
          row.player.displayName.toLowerCase().includes(term) ||
          (row.player.email ?? "").toLowerCase().includes(term),
      );
    }
    return rosterRows.filter((row) => {
      const levelIds = effectiveLevelIds(row);
      if (rosterFilter === "unassigned" && levelIds.length > 0) return false;
      if (rosterFilter !== "all" && rosterFilter !== "unassigned" && !levelIds.includes(rosterFilter)) {
        return false;
      }
      if (!term) return true;
      return (
        row.player.displayName.toLowerCase().includes(term) ||
        (row.player.email ?? "").toLowerCase().includes(term)
      );
    });
  }, [effectiveLevelIds, otherSeasonRows, rosterFilter, rosterRows, deferredRosterSearch]);

  const visibleIds = useMemo(() => visibleRows.map((row) => row.player.id), [visibleRows]);
  const selectedVisibleIds = useMemo(
    () => selectedPlayerIds.filter((id) => visibleIds.includes(id)),
    [selectedPlayerIds, visibleIds],
  );
  const allVisibleSelected =
    visibleIds.length > 0 && selectedVisibleIds.length === visibleIds.length;
  const someVisibleSelected =
    selectedVisibleIds.length > 0 && selectedVisibleIds.length < visibleIds.length;
  const isFiltered = rosterFilter !== "all" || deferredRosterSearch.trim().length > 0;

  function levelLabel(levelId: string): string {
    return levelNameById.get(levelId) ?? "that division level";
  }

  /**
   * The division player an add or import line resolves to, mirroring the server: an email
   * match first, then the same name with no conflicting email. The server reuses that player
   * instead of creating a new one: it moves them from their level of the same match type as
   * `targetLevelId`, or adds the level alongside one of the other match type, so the forms say
   * so. `levelId` is the player's level of that match type, "" when they have none.
   */
  function findExistingPlayer(
    name: string,
    email: string,
    targetLevelId: string,
  ): { player: User; levelId: string } | null {
    const safeEmail = email.trim().toLowerCase();
    const safeName = normalizedName(name);
    const byEmail = safeEmail
      ? players.find((player) => (player.email ?? "").trim().toLowerCase() === safeEmail)
      : undefined;
    const byName =
      !byEmail && safeName
        ? players.find((player) => {
            if (normalizedName(player.displayName) !== safeName) return false;
            const recordEmail = (player.email ?? "").trim().toLowerCase();
            return !safeEmail || !recordEmail || recordEmail === safeEmail;
          })
        : undefined;
    const player = byEmail ?? byName;
    if (!player) return null;
    const row = rosterRows.find((candidate) => candidate.player.id === player.id);
    return {
      player,
      levelId: row && targetLevelId ? effectiveSlotLevelId(row, matchTypeOfLevel(targetLevelId)) : "",
    };
  }

  // ---- Roster actions ---------------------------------------------------
  /** The membership a row holds in one match type, if any. */
  function slotMembership(row: RosterRow, matchType: DivisionMatchType): DivisionMembership | undefined {
    return row.memberships.find((m) => matchTypeOfLevel(m.divisionLevelId) === matchType);
  }

  /**
   * The status a write to one slot keeps: that slot's own, so a player waitlisted for singles
   * stays waitlisted when moved between singles levels. A new slot starts active.
   */
  function slotStatus(row: RosterRow, matchType: DivisionMatchType): "active" | "waitlisted" {
    return slotMembership(row, matchType)?.status === "waitlisted" ? "waitlisted" : "active";
  }

  async function assignLevel(row: RosterRow, matchType: DivisionMatchType, nextLevelId: string) {
    if (!division) return;
    if (rosterLoadError) {
      // Without the membership the write cannot keep a waitlisted player waitlisted.
      setRosterAlert({ tone: "error", message: ROSTER_UNAVAILABLE_MESSAGE, retry: retryRosterLoad });
      return;
    }
    const userId = row.player.id;
    const key = slotKey(userId, matchType);
    const previous = effectiveSlotLevelId(row, matchType);
    if (nextLevelId === previous) return;
    if (!nextLevelId) {
      // Clearing a player's only level takes them off this season's roster, which can also
      // take them off the division. That is the same write as Remove, so it gets the same
      // confirmation; an arrow key on a focused select must never remove someone. Clearing one
      // of two levels leaves them on the roster, but is still confirmed for the same reason.
      const keepsAnother = effectiveLevelIds(row).some((id) => id !== previous);
      setRemoveTarget({ row, viaSelect: true, ...(keepsAnother ? { levelId: previous } : {}) });
      return;
    }
    setPendingLevels((current) => ({ ...current, [key]: nextLevelId }));
    setSavingRowIds((current) => (current.includes(userId) ? current : [...current, userId]));
    setRosterAlert(null);
    const verb = previous ? "moved to" : "added to";
    try {
      await upsertDivisionMembership({
        divisionId: division.id,
        seasonId: adminSeasonId,
        divisionLevelId: nextLevelId,
        userId,
        name: row.player.displayName,
        email: row.player.email || undefined,
        phone: row.player.phone || undefined,
        role: row.membership?.role,
        status: slotStatus(row, matchType),
      });
      flashSaved(userId);
      announce(`${row.player.displayName} ${verb} ${levelLabel(nextLevelId)}.`);
    } catch (e) {
      // Roll the optimistic value back so the select never lies about what was saved.
      setPendingLevels((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
      setRosterAlert({
        tone: "error",
        message: `Couldn't ${previous ? "move" : "add"} ${row.player.displayName} to ${levelLabel(nextLevelId)}. ${describeError(e, "Try again.")}`,
        retry: () => void assignLevel(row, matchType, nextLevelId),
      });
    } finally {
      setSavingRowIds((current) => current.filter((id) => id !== userId));
    }
  }

  // The timer below fires after later renders, so it calls the latest assignLevel, which
  // reads the latest pending state.
  const assignLevelRef = useRef(assignLevel);
  assignLevelRef.current = assignLevel;
  const effectiveSlotLevelRef = useRef(effectiveSlotLevelId);
  effectiveSlotLevelRef.current = effectiveSlotLevelId;

  function onRowLevelChange(row: RosterRow, matchType: DivisionMatchType, nextLevelId: string) {
    const key = slotKey(row.player.id, matchType);
    setDraftLevels((current) => ({ ...current, [key]: nextLevelId }));
    clearTimeout(draftTimers.current[key]);
    const commit = (flushing: boolean) => {
      delete draftTimers.current[key];
      delete draftCommits.current[key];
      if (nextLevelId === effectiveSlotLevelRef.current(row, matchType)) {
        // Arrowed away and back again: nothing to write.
        clearDraftLevel(key);
        return;
      }
      if (!nextLevelId && flushing) {
        // The draft keeps showing "Unassigned" until the confirmation is answered. A season
        // change drops it instead, since the confirmation would name the wrong season.
        clearDraftLevel(key);
        return;
      }
      // assignLevel opens the confirmation for an empty choice, and leaves the draft showing
      // it until that is answered.
      if (nextLevelId) clearDraftLevel(key);
      void assignLevelRef.current(row, matchType, nextLevelId);
    };
    draftCommits.current[key] = commit;
    draftTimers.current[key] = setTimeout(() => commit(false), LEVEL_COMMIT_DELAY_MS);
  }

  /** Writes every pending row change now, for the season they were made in. */
  function flushDraftLevels() {
    Object.entries(draftCommits.current).forEach(([key, commit]) => {
      clearTimeout(draftTimers.current[key]);
      commit(true);
    });
  }

  /** Drops every draft a row holds, whichever slot it is in. */
  function clearRowDrafts(userId: string) {
    DIVISION_MATCH_TYPES.forEach((type) => clearDraftLevel(slotKey(userId, type)));
  }

  function cancelRemove() {
    if (removeTarget) clearRowDrafts(removeTarget.row.player.id);
    setRemoveTarget(null);
  }

  /** Runs inside the remove confirmation; a rejection keeps the dialog open with the error. */
  async function confirmRemoveFromRoster() {
    if (!division || !removeTarget) return;
    const { row, levelId: onlyLevelId } = removeTarget;
    const userId = row.player.id;
    clearRowDrafts(userId);
    const name = row.player.displayName;
    setRosterAlert(null);
    // Removing one of two levels leaves the player on the roster and in the selection.
    if (!onlyLevelId) {
      setPendingNewPlayers((current) => current.filter((entry) => entry.userId !== userId));
      setSelectedPlayerIds((current) => current.filter((id) => id !== userId));
    }
    // The slots this removal clears: one, or every slot the row holds.
    const clearedKeys = onlyLevelId
      ? [slotKey(userId, matchTypeOfLevel(onlyLevelId))]
      : DIVISION_MATCH_TYPES.map((type) => slotKey(userId, type));
    // Set the override *before* the await. Writing it afterwards raced the memberships
    // snapshot: if the snapshot landed during the call, the settle effect ran with no entry
    // to clear and the one written next was stranded, masking later remote changes forever.
    setPendingLevels((current) => {
      const next = { ...current };
      clearedKeys.forEach((key) => {
        next[key] = null;
      });
      return next;
    });
    const rollback = () =>
      setPendingLevels((current) => {
        const next = { ...current };
        clearedKeys.forEach((key) => delete next[key]);
        return next;
      });
    try {
      const { removed, detachedFromDivision } = await removeDivisionMembership({
        divisionId: division.id,
        seasonId: adminSeasonId,
        userId,
        ...(onlyLevelId ? { divisionLevelId: onlyLevelId } : {}),
      });
      setRemoveTarget(null);
      if (onlyLevelId && removed > 0) {
        flashSaved(userId);
        announce(`${name} removed from ${levelLabel(onlyLevelId)}. Their other level is kept.`, {
          toast: true,
        });
        return;
      }
      if (removed === 0) {
        // Nothing to archive — the player was already off this season's roster. Say so
        // instead of leaving the button looking broken.
        rollback();
        const message = `${name} was already off the ${adminSeason.name} roster. Nothing changed.`;
        setRosterAlert({ tone: "info", message });
        announce(message);
        return;
      }
      flashSaved(userId);
      setFocusRequest("roster");
      announce(
        detachedFromDivision
          ? `${name} removed from ${adminSeason.name} and from the division. Their match history is kept.`
          : `${name} removed from the ${adminSeason.name} roster. Their match history is kept.`,
        { toast: true },
      );
    } catch (e) {
      rollback();
      throw e;
    }
  }

  const bulkAssign = useAsyncAction(
    async () => {
      if (!division || !bulkLevelId || selectedVisibleIds.length === 0) return 0;
      if (rosterLoadError) throw new Error(ROSTER_UNAVAILABLE_MESSAGE);
      setRosterAlert(null);
      const bulkType = matchTypeOfLevel(bulkLevelId);
      const bulkKey = (row: RosterRow) => slotKey(row.player.id, bulkType);
      // A level of one match type moves players between levels of that type and is added
      // beside a level of the other type.
      const targets = visibleRows
        .filter((row) => selectedVisibleIds.includes(row.player.id))
        .filter((row) => effectiveSlotLevelId(row, bulkType) !== bulkLevelId);
      if (targets.length === 0) {
        // Every selected player is already on that level. Treat it as done.
        setSelectedPlayerIds([]);
        return 0;
      }
      setPendingLevels((current) => {
        const next = { ...current };
        targets.forEach((row) => {
          next[bulkKey(row)] = bulkLevelId;
        });
        return next;
      });
      try {
        const results = await mapWithConcurrency(targets, ROSTER_WRITE_CONCURRENCY, (row) =>
          upsertDivisionMembership({
            divisionId: division.id,
            seasonId: adminSeasonId,
            divisionLevelId: bulkLevelId,
            userId: row.player.id,
            name: row.player.displayName,
            email: row.player.email || undefined,
            phone: row.player.phone || undefined,
            role: row.membership?.role,
            status: slotStatus(row, bulkType),
          }),
        );
        const failures = results.filter(isFailure);
        results.forEach((result) => {
          if (!isFailure(result)) flashSaved(result.item.player.id);
        });
        if (failures.length > 0) {
          // Roll back only the rows that did not land, so no select keeps showing a division
          // that was never saved. Without this the stale override never settles, because the
          // snapshot it is compared against still holds the player's old level.
          setPendingLevels((current) => {
            const next = { ...current };
            failures.forEach(({ item }) => delete next[bulkKey(item)]);
            return next;
          });
          setSelectedPlayerIds(failures.map(({ item }) => item.player.id));
          const [first] = failures;
          throw new PartialWriteError(
            `Assigned ${results.length - failures.length} of ${results.length} players. ` +
              `${describeError(first.error, "The rest couldn't be saved.")} ` +
              "The players that weren't assigned are still selected.",
          );
        }
        setSelectedPlayerIds([]);
        return targets.length;
      } catch (e) {
        if (!(e instanceof PartialWriteError)) {
          setPendingLevels((current) => {
            const next = { ...current };
            targets.forEach((row) => delete next[bulkKey(row)]);
            return next;
          });
        }
        throw e;
      }
    },
    {
      successMessage: (count) =>
        count === 0
          ? `Everyone selected is already in ${levelLabel(bulkLevelId)}.`
          : `${plural(count, "player", "players")} assigned to ${levelLabel(bulkLevelId)}.`,
      errorMessage: "Couldn't assign the selected players. Try again.",
    },
  );

  const addPlayer = useAsyncAction(
    async () => {
      if (!division || !addPlayerName.trim() || !addPlayerLevelId) return null;
      const name = addPlayerName.trim();
      const result = await upsertDivisionMembership({
        divisionId: division.id,
        seasonId: adminSeasonId,
        divisionLevelId: addPlayerLevelId,
        name,
        email: addPlayerEmail.trim() || undefined,
      });
      setPendingNewPlayers((current) => [
        {
          userId: result.userId,
          name,
          email: addPlayerEmail.trim(),
          levelId: addPlayerLevelId,
        },
        ...current.filter((entry) => entry.userId !== result.userId),
      ]);
      flashSaved(result.userId);
      setAddPlayerOpen(false);
      setAddPlayerName("");
      setAddPlayerEmail("");
      return { name, createdPlaceholder: result.createdPlaceholder, levelId: addPlayerLevelId };
    },
    {
      successMessage: (result) =>
        result
          ? `${result.name} added to ${levelLabel(result.levelId)}${result.createdPlaceholder ? " as a placeholder" : ""}.`
          : "",
      errorMessage: "Couldn't add the player. Try again.",
    },
  );

  const importEntries = useMemo(() => parseRosterPaste(importText), [importText]);
  const importPreview = importEntries.map((entry) => ({
    entry,
    existing: findExistingPlayer(entry.name, entry.email, importLevelId),
  }));
  const importMoves = importPreview.filter(
    ({ existing }) => existing?.levelId && existing.levelId !== importLevelId,
  ).length;
  const addPlayerExisting =
    addPlayerOpen && (addPlayerName.trim() || addPlayerEmail.trim())
      ? findExistingPlayer(addPlayerName, addPlayerEmail, addPlayerLevelId)
      : null;

  const importRoster = useAsyncAction(
    async () => {
      if (!division || !importLevelId || importEntries.length === 0) return 0;
      const levelId = importLevelId;
      const results = await mapWithConcurrency(
        importEntries,
        ROSTER_WRITE_CONCURRENCY,
        (entry) =>
          upsertDivisionMembership({
            divisionId: division.id,
            seasonId: adminSeasonId,
            divisionLevelId: levelId,
            name: entry.name || undefined,
            email: entry.email || undefined,
          }),
      );
      // Keep whatever landed, whether or not the rest failed, so the roster reflects reality.
      const created = results.flatMap((result) =>
        isFailure(result)
          ? []
          : [
              {
                userId: result.value.userId,
                // An email-only line has no name; the server names the placeholder after the
                // address, so mirror that rather than showing a blank row.
                name: result.item.name || result.item.email,
                email: result.item.email,
                levelId,
              },
            ],
      );
      if (created.length > 0) {
        setPendingNewPlayers((current) => [
          ...created,
          ...current.filter((existing) => !created.some((row) => row.userId === existing.userId)),
        ]);
      }
      const failures = results.filter(isFailure);
      if (failures.length > 0) {
        // Leave only the lines that failed, so importing again cannot add anyone twice.
        setImportText(failures.map(({ item }) => rosterLine(item)).join("\n"));
        const [first] = failures;
        throw new PartialWriteError(
          `Imported ${created.length} of ${results.length} players. ` +
            `${describeError(first.error, "The rest couldn't be added.")} ` +
            `The ${failures.length === 1 ? "line that failed is" : `${failures.length} lines that failed are`} still in the box; fix and import again.`,
        );
      }
      setImportOpen(false);
      setImportText("");
      return created.length;
    },
    {
      successMessage: (count) => `${plural(count, "player", "players")} imported into ${levelLabel(importLevelId)}.`,
      errorMessage: "Couldn't import this roster. Try again.",
    },
  );

  function openPlayerDetail(row: RosterRow) {
    const p = row.player;
    const levelIds: Partial<Record<DivisionMatchType, string>> = {};
    seasonMatchTypes.forEach((type) => {
      const levelId = effectiveSlotLevelId(row, type);
      if (levelId) levelIds[type] = levelId;
    });
    // An unassigned player opens on the season's first level, so Save has something to write.
    if (Object.keys(levelIds).length === 0 && adminSeasonLevels[0]) {
      levelIds[matchTypeOfLevel(adminSeasonLevels[0].id)] = adminSeasonLevels[0].id;
    }
    // Leadership is the division's leaderIds; the membership's role only mirrors it.
    const role = (division?.leaderIds ?? []).includes(p.id) ? "division_leader" : "player";
    const status = row.membership?.status === "waitlisted" ? "waitlisted" : "active";
    setNeedsMergeForUserId(p.id);
    setMergeSourceUserId("");
    setSelectedMatchIds([]);
    setEditName(p.displayName ?? "");
    setEditEmail(p.email ?? "");
    setEditPhone(p.phone ?? "");
    setEditRole(role);
    setEditStatus(status);
    setEditLevelIds(levelIds);
    setDetailBaseline({
      name: p.displayName ?? "",
      email: p.email ?? "",
      phone: p.phone ?? "",
      role,
      status,
      levelIds,
    });
    setEditingPlayerId(p.id);
    setLinkActionMessage(null);
    savePlayer.reset();
    linkMatches.reset();
    updateContact.reset();
    undoLink.reset();
    undoContact.reset();
    setExpandedPlayerId(p.id);
  }

  function closePlayerDetail() {
    setExpandedPlayerId(null);
  }

  function selectTab(tab: AdminTab) {
    setActiveTab(tab);
  }

  function onTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const next = TABS[nextIndex].id;
    selectTab(next);
    tabRefs.current[next]?.focus();
  }

  function goToReports() {
    setActiveTab("tools");
    setOpenToolPanel("reports");
    setFocusRequest("reports");
  }

  function goToResults() {
    setActiveTab("tools");
    setFocusRequest("results");
  }

  function showLevelOnRoster(levelId: string) {
    setActiveTab("roster");
    setRosterSearch("");
    setRosterFilter(levelId);
    setFocusRequest("roster");
  }

  function goToUnassigned() {
    setActiveTab("roster");
    setRosterFilter("unassigned");
    setFocusRequest("roster");
  }

  function toggleToolPanel(panel: Exclude<ToolPanel, null>) {
    const next = openToolPanel === panel ? null : panel;
    setOpenToolPanel(next);
    if (next) setFocusRequest(next);
  }

  const noLevelsYet = adminSeasonLevels.length === 0;
  const detailRow = expandedPlayerId
    ? [...rosterRows, ...otherSeasonRows].find((row) => row.player.id === expandedPlayerId) ?? null
    : null;
  // Registered players manage their own email and phone; the server keeps theirs whatever is
  // typed here, so the detail fields are read-only rather than silently ignored.
  const detailRegistered = detailRow ? detailRow.player.isRegistered !== false : false;
  const detailDirty =
    detailRow !== null &&
    (editName !== detailBaseline.name ||
      editEmail !== detailBaseline.email ||
      editPhone !== detailBaseline.phone ||
      editRole !== detailBaseline.role ||
      editStatus !== detailBaseline.status ||
      DIVISION_MATCH_TYPES.some(
        (type) => (editLevelIds[type] ?? "") !== (detailBaseline.levelIds[type] ?? ""),
      ) ||
      selectedMatchIds.length > 0);
  const disputedCount = reportsAwaitingResolution.filter((m) => m.status === "disputed").length;
  const unansweredCount = reportsAwaitingResolution.length - disputedCount;
  const toolsAttentionCount =
    messageReports.length + reportsAwaitingResolution.length + appealsAwaitingDecision.length;
  const pageLoading = loading || !accessChecked;
  // A leader's list is one group and renders as before; an app developer's is grouped by
  // how they relate to each division, so the ones they run stay at the top.
  const divisionPickerGroups = (["leader", "player", "other", "demo"] as const)
    .map((relation) => ({
      relation,
      options: divisionOptions.filter((option) => option.relation === relation),
    }))
    .filter((group) => group.options.length > 0);
  // Counted only once the roster snapshots have landed; before that everyone reads as unassigned.
  const knownUnassignedCount = rosterReady && !rosterLoadError ? unassignedCount : 0;
  const showAttention =
    Boolean(division) &&
    !pageLoading &&
    !viewAsUser &&
    (messageReports.length > 0 ||
      reportsAwaitingResolution.length > 0 ||
      appealsAwaitingDecision.length > 0 ||
      knownUnassignedCount > 0);
  const bulkBarVisible = activeTab === "roster" && !viewAsUser && selectedVisibleIds.length > 0;

  return (
    <div style={styles.page}>
      <AppNav active="admin" />

      <main style={{ ...styles.main, ...(bulkBarVisible ? { paddingBottom: 220 } : {}) }}>
        <div style={styles.adminHeader}>
          <div style={styles.headerTitleGroup}>
            <h1 style={styles.pageTitle}>Division admin</h1>
            {division && !pageLoading && divisionOptions.length > 1 ? (
              <div style={styles.headerSeason}>
                <label htmlFor="admin-division" style={styles.headerSeasonLabel}>
                  Division
                </label>
                <select
                  id="admin-division"
                  style={styles.headerSelect}
                  value={division.id}
                  onChange={(e) => {
                    // Save any typed-but-unsaved level choice before the page switches over.
                    flushDraftLevels();
                    onSelectDivision(e.target.value);
                  }}
                >
                  {divisionPickerGroups.length === 1
                    ? divisionPickerGroups[0].options.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.name}
                        </option>
                      ))
                    : divisionPickerGroups.map((group) => (
                        <optgroup key={group.relation} label={DIVISION_GROUP_LABELS[group.relation]}>
                          {group.options.map((option) => (
                            <option key={option.id} value={option.id}>
                              {option.name}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                </select>
              </div>
            ) : null}
            {division && !pageLoading ? (
              <div style={styles.headerSeason}>
                <label htmlFor="admin-season" style={styles.headerSeasonLabel}>
                  Season
                </label>
                <select
                  id="admin-season"
                  style={styles.headerSelect}
                  value={adminSeasonId}
                  onChange={(e) => {
                    flushDraftLevels();
                    setAdminSeasonId(e.target.value);
                    onSeasonChange(e.target.value);
                  }}
                >
                  {seasonOptions.map((season) => (
                    <option key={season.id} value={season.id}>
                      {season.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
          </div>
          {division && !pageLoading ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setViewAsUser((current) => !current)}
            >
              {viewAsUser ? "Exit user view" : "View as user"}
            </Button>
          ) : null}
        </div>

        {division && !pageLoading && !viewAsUser ? (
          <p style={styles.headerSummary}>
            <strong style={{ color: styles.pageTitle.color }}>{division.name}</strong>
            {rosterReady && !rosterLoadError ? (
              <>
                {" · "}
                {plural(rosterRows.length, "player", "players")} ·{" "}
                {plural(adminSeasonLevels.length, "division level", "division levels")} ·{" "}
                {unassignedCount} unassigned
              </>
            ) : null}
          </p>
        ) : null}

        {division && !pageLoading && !viewAsUser ? (
          <CurrentSeasonControl
            division={division}
            selectedSeasonId={adminSeasonId}
            selectedSeasonName={adminSeason.name}
          />
        ) : null}

        {!pageLoading && !viewAsUser && isAdminRole(viewer?.role) ? (
          <LeagueAttention
            divisionNames={new Map(divisionOptions.map((option) => [option.id, option.name] as const))}
            currentDivisionId={division?.id ?? null}
            onOpenDivision={(divisionId) => {
              flushDraftLevels();
              onSelectDivision(divisionId);
            }}
          />
        ) : null}

        {error ? (
          <InlineAlert tone="error" title="Couldn't load the admin page." style={styles.blockGap}>
            <p style={{ margin: 0 }}>{error}</p>
            <PermissionHints
              hints={divisionAccessDenied ? DIVISION_ACCESS_HINTS : null}
              authDebug={authDebug}
            />
          </InlineAlert>
        ) : null}

        {showAttention ? (
          <section aria-labelledby="admin-attention-title" style={styles.attention}>
            <h2 id="admin-attention-title" style={styles.attentionTitle}>
              Needs your attention
            </h2>
            <ul style={styles.attentionList}>
              {messageReports.length > 0 ? (
                <li style={styles.attentionItem}>
                  <span style={styles.attentionText}>
                    <strong>{plural(messageReports.length, "reported message", "reported messages")}</strong>{" "}
                    {messageReports.length === 1 ? "is" : "are"} waiting for review.
                  </span>
                  <Button size="sm" variant="secondary" onClick={goToReports}>
                    Review reports
                  </Button>
                </li>
              ) : null}
              {reportsAwaitingResolution.length > 0 ? (
                <li style={styles.attentionItem}>
                  <span style={styles.attentionText}>
                    {disputedCount > 0 && unansweredCount > 0 ? (
                      <>
                        <strong>{plural(reportsAwaitingResolution.length, "result", "results")} to resolve</strong>:{" "}
                        {disputedCount} disputed, {unansweredCount} not confirmed by the opposing side.
                      </>
                    ) : disputedCount > 0 ? (
                      <>
                        <strong>{plural(disputedCount, "disputed result", "disputed results")}</strong> to resolve.
                      </>
                    ) : (
                      <>
                        <strong>{plural(unansweredCount, "reported result", "reported results")}</strong>{" "}
                        the opposing side hasn&rsquo;t confirmed.
                      </>
                    )}
                  </span>
                  <Button size="sm" variant="secondary" onClick={goToResults}>
                    Review results
                  </Button>
                </li>
              ) : null}
              {appealsAwaitingDecision.length > 0 ? (
                <li style={styles.attentionItem}>
                  <span style={styles.attentionText}>
                    <strong>{plural(appealsAwaitingDecision.length, "result appeal", "result appeals")}</strong>{" "}
                    {appealsAwaitingDecision.length === 1 ? "is" : "are"} waiting for a decision.
                  </span>
                  <Button size="sm" variant="secondary" onClick={goToResults}>
                    Review appeals
                  </Button>
                </li>
              ) : null}
              {knownUnassignedCount > 0 ? (
                <li style={{ ...styles.attentionItem, ...styles.attentionItemUnassigned }}>
                  <span style={styles.attentionText}>
                    <strong>{plural(unassignedCount, "player has", "players have")}</strong> no division level
                    for {adminSeason.name}. They won&rsquo;t appear in any schedule or standings.
                  </span>
                  <Button size="sm" variant="secondary" onClick={goToUnassigned} className="tl-tint" style={styles.unassignedButton}>
                    Show unassigned
                  </Button>
                </li>
              ) : null}
            </ul>
          </section>
        ) : null}

        {pageLoading ? (
          <LoadingBlock label="Loading division…" rows={6} rowHeight={28} style={styles.placeholder} />
        ) : !division ? (
          <section style={styles.card} aria-labelledby="create-division-title">
            <h2 id="create-division-title" style={styles.sectionTitle}>Create your division</h2>
            <p style={styles.hint}>
              You aren&rsquo;t managing a division yet. Create one to set up seasons, division
              levels, and your roster.
            </p>
            <form
              style={styles.formRow}
              onSubmit={(event) => {
                event.preventDefault();
                void createDivisionAction.run();
              }}
            >
              <Field id="new-division-name" label="Division name" style={{ flex: "1 1 240px" }}>
                <input
                  id="new-division-name"
                  style={styles.input}
                  value={newDivisionName}
                  onChange={(e) => setNewDivisionName(e.target.value)}
                  placeholder="e.g. Office A"
                  autoComplete="off"
                />
              </Field>
              <Button
                type="submit"
                pending={createDivisionAction.pending}
                pendingLabel="Creating…"
                disabled={!newDivisionName.trim()}
              >
                Create division
              </Button>
            </form>
            {createDivisionAction.error ? (
              <InlineAlert tone="error" style={styles.blockGap}>
                {createDivisionAction.error}
              </InlineAlert>
            ) : null}
          </section>
        ) : viewAsUser ? (
          <section style={styles.card}>
            <h2 style={styles.sectionTitle}>{division.name}</h2>
            <p style={styles.hint}>User preview: admin-only setup, repair, export, and edit controls are hidden.</p>
            <p style={styles.hint}>
              {plural(rosterRows.length, "player", "players")} visible to users in {adminSeason.name}.
            </p>
          </section>
        ) : (
          <>
            <div style={styles.tabBar} role="tablist" aria-label="Admin sections">
              {TABS.map((tab, index) => {
                const active = activeTab === tab.id;
                const badge =
                  tab.id === "tools" && toolsAttentionCount > 0 ? (
                    <>
                      <CountPill count={toolsAttentionCount} />
                      <span className="sr-only">, {toolsAttentionCount} to review</span>
                    </>
                  ) : tab.id === "roster" && knownUnassignedCount > 0 ? (
                    <>
                      <CountPill count={unassignedCount} tone="unassigned" />
                      <span className="sr-only">, {unassignedCount} unassigned</span>
                    </>
                  ) : null;
                return (
                  <button
                    key={tab.id}
                    ref={(node) => {
                      tabRefs.current[tab.id] = node;
                    }}
                    type="button"
                    role="tab"
                    id={`admin-tab-${tab.id}`}
                    aria-selected={active}
                    aria-controls={`admin-panel-${tab.id}`}
                    tabIndex={active ? 0 : -1}
                    className={`${css.tab} ${active ? css.tabActive : ""}`}
                    onClick={() => selectTab(tab.id)}
                    onKeyDown={(event) => onTabKeyDown(event, index)}
                  >
                    {tab.label}
                    {badge}
                  </button>
                );
              })}
            </div>

            {activeTab === "roster" ? (
              <RosterPanel
                adminSeason={adminSeason}
                adminSeasonLevels={adminSeasonLevels}
                levelNameById={levelNameById}
                noLevelsYet={noLevelsYet}
                rosterReady={rosterReady}
                rosterLoadError={rosterLoadError}
                retryRosterLoad={retryRosterLoad}
                rosterRows={rosterRows}
                otherSeasonRows={otherSeasonRows}
                otherSeasonIds={otherSeasonIds}
                otherSeasonNames={otherSeasonNames}
                visibleRows={visibleRows}
                visibleIds={visibleIds}
                allVisibleSelected={allVisibleSelected}
                someVisibleSelected={someVisibleSelected}
                isFiltered={isFiltered}
                unassignedCount={unassignedCount}
                countByLevelId={countByLevelId}
                seasonMatchTypes={seasonMatchTypes}
                effectiveSlotLevelId={effectiveSlotLevelId}
                effectiveLevelIds={effectiveLevelIds}
                draftLevels={draftLevels}
                savingRowIds={savingRowIds}
                savedFlashIds={savedFlashIds}
                removeTarget={removeTarget}
                setRemoveTarget={setRemoveTarget}
                rosterSearch={rosterSearch}
                setRosterSearch={setRosterSearch}
                rosterFilter={rosterFilter}
                setRosterFilter={setRosterFilter}
                rosterAlert={rosterAlert}
                setRosterAlert={setRosterAlert}
                selectedPlayerIds={selectedPlayerIds}
                setSelectedPlayerIds={setSelectedPlayerIds}
                rosterHeadingRef={rosterHeadingRef}
                addPlayer={addPlayer}
                importRoster={importRoster}
                setAddPlayerOpen={setAddPlayerOpen}
                setImportOpen={setImportOpen}
                selectTab={selectTab}
                onRowLevelChange={onRowLevelChange}
                openPlayerDetail={openPlayerDetail}
              />
            ) : null}

            {activeTab === "divisions" ? (
              <DivisionsPanel
                division={division}
                adminSeason={adminSeason}
                adminSeasonLevels={adminSeasonLevels}
                countByLevelId={countByLevelId}
                loadingDivisionLevels={loadingDivisionLevels}
                divisionLevelsError={divisionLevelsError}
                divisionLevelsPermissionHint={divisionLevelsPermissionHint}
                authDebug={authDebug}
                levelMessage={levelMessage}
                setLevelMessage={setLevelMessage}
                codeCopied={codeCopied}
                copyInviteCode={copyInviteCode}
                openLevelForm={openLevelForm}
                showLevelOnRoster={showLevelOnRoster}
              />
            ) : null}

            {activeTab === "tools" ? (
              <ToolsPanel
                adminSeason={adminSeason}
                adminSeasonLevels={adminSeasonLevels}
                openToolPanel={openToolPanel}
                toggleToolPanel={toggleToolPanel}
                reportsHeadingRef={reportsHeadingRef}
                resultsHeadingRef={resultsHeadingRef}
                schedulerHeadingRef={schedulerHeadingRef}
                messageReports={messageReports}
                reportErrors={reportErrors}
                resolvingReportId={resolvingReportId}
                removeReportTarget={removeReportTarget}
                setRemoveReportTarget={setRemoveReportTarget}
                dismissReport={dismissReport}
                reportsAwaitingResolution={reportsAwaitingResolution}
                appealsAwaitingDecision={appealsAwaitingDecision}
                repairRankings={repairRankings}
                repairMessage={repairMessage}
                setRepairMessage={setRepairMessage}
                exportCsv={exportCsv}
                exportingType={exportingType}
                runExport={runExport}
                csvMessage={csvMessage}
                setCsvMessage={setCsvMessage}
                rrDivisionLevelId={rrDivisionLevelId}
                setRrDivisionLevelId={setRrDivisionLevelId}
                rrSelectedLevelIsDoubles={rrSelectedLevelIsDoubles}
                rrMemberships={rrMemberships}
                rrMembershipsError={rrMembershipsError}
                retryRrMemberships={retryRrMemberships}
                rrSelectedPlayerIds={rrSelectedPlayerIds}
                setRrSelectedPlayerIds={setRrSelectedPlayerIds}
                toggleRrPlayer={toggleRrPlayer}
                rrDoubleRoundRobin={rrDoubleRoundRobin}
                setRrDoubleRoundRobin={setRrDoubleRoundRobin}
                rrIntervalDays={rrIntervalDays}
                setRrIntervalDays={setRrIntervalDays}
                rrStartDate={rrStartDate}
                setRrStartDate={setRrStartDate}
                rrDateError={rrDateError}
                setRrDateError={setRrDateError}
                rrSeedByRankings={rrSeedByRankings}
                setRrSeedByRankings={setRrSeedByRankings}
                rrClearExisting={rrClearExisting}
                setRrClearExisting={setRrClearExisting}
                rrFormError={rrFormError}
                setRrFormError={setRrFormError}
                rrPreview={rrPreview}
                setRrPreview={setRrPreview}
                rrPreviewStartAt={rrPreviewStartAt}
                rrNameById={rrNameById}
                rrMessage={rrMessage}
                setRrMessage={setRrMessage}
                handleRrGeneratePreview={handleRrGeneratePreview}
                requestRrPublish={requestRrPublish}
                playoffs={playoffs}
                playoffsHeadingRef={playoffsHeadingRef}
              />
            ) : null}
          </>
        )}
      </main>

      {bulkBarVisible ? (
        <div style={styles.bulkBar} role="region" aria-label="Bulk actions for selected players">
          {bulkAssign.error ? (
            <InlineAlert tone="error" style={styles.bulkError} onDismiss={() => bulkAssign.setError(null)}>
              {bulkAssign.error}
            </InlineAlert>
          ) : null}
          <span style={styles.bulkCount}>
            {plural(selectedVisibleIds.length, "player", "players")} selected
          </span>
          <span style={styles.bulkDivider} aria-hidden="true" />
          <label htmlFor="bulk-level" style={styles.bulkAssign}>
            Assign to
          </label>
          <select
            id="bulk-level"
            style={styles.bulkSelect}
            value={bulkLevelId}
            onChange={(e) => setBulkLevelId(e.target.value)}
          >
            {adminSeasonLevels.map((level) => (
              <option key={level.id} value={level.id}>
                {level.name}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            variant="secondary"
            pending={bulkAssign.pending}
            pendingLabel="Assigning…"
            disabled={!bulkLevelId}
            onClick={() => void bulkAssign.run()}
          >
            {bulkAssign.error ? "Try again" : `Assign ${selectedVisibleIds.length}`}
          </Button>
          <button
            type="button"
            className={css.bulkClear}
            disabled={bulkAssign.pending}
            onClick={() => {
              bulkAssign.setError(null);
              setSelectedPlayerIds([]);
            }}
          >
            Clear selection
          </button>
        </div>
      ) : null}

      {/* ---- Dialogs ---------------------------------------------------- */}

      <AddPlayerDialog
        division={division}
        adminSeason={adminSeason}
        adminSeasonLevels={adminSeasonLevels}
        levelLabel={levelLabel}
        addPlayer={addPlayer}
        addPlayerOpen={addPlayerOpen}
        setAddPlayerOpen={setAddPlayerOpen}
        addPlayerName={addPlayerName}
        setAddPlayerName={setAddPlayerName}
        addPlayerEmail={addPlayerEmail}
        setAddPlayerEmail={setAddPlayerEmail}
        addPlayerLevelId={addPlayerLevelId}
        setAddPlayerLevelId={setAddPlayerLevelId}
        addPlayerExisting={addPlayerExisting}
      />

      <ImportRosterDialog
        adminSeason={adminSeason}
        adminSeasonLevels={adminSeasonLevels}
        levelLabel={levelLabel}
        importRoster={importRoster}
        importOpen={importOpen}
        setImportOpen={setImportOpen}
        importText={importText}
        setImportText={setImportText}
        importEntries={importEntries}
        importPreview={importPreview}
        importMoves={importMoves}
        importLevelId={importLevelId}
        setImportLevelId={setImportLevelId}
      />

      <LevelFormDialog
        adminSeason={adminSeason}
        levelFormOpen={levelFormOpen}
        setLevelFormOpen={setLevelFormOpen}
        saveLevel={saveLevel}
        levelFormDirty={levelFormDirty}
        levelName={levelName}
        setLevelName={setLevelName}
        levelNameTaken={levelNameTaken}
        levelSkill={levelSkill}
        setLevelSkill={setLevelSkill}
        levelMatchType={levelMatchType}
        setLevelMatchType={setLevelMatchType}
        levelDescription={levelDescription}
        setLevelDescription={setLevelDescription}
      />

      <PlayerDetailDialog
        detailRow={detailRow}
        closePlayerDetail={closePlayerDetail}
        adminSeason={adminSeason}
        adminSeasonLevels={adminSeasonLevels}
        noLevelsYet={noLevelsYet}
        effectiveLevelIds={effectiveLevelIds}
        seasonMatchTypes={seasonMatchTypes}
        levelLabel={levelLabel}
        otherSeasonIds={otherSeasonIds}
        otherSeasonNames={otherSeasonNames}
        detailDirty={detailDirty}
        detailBusy={detailBusy}
        detailRegistered={detailRegistered}
        editName={editName}
        setEditName={setEditName}
        editLevelIds={editLevelIds}
        setEditLevelIds={setEditLevelIds}
        leadership={
          detailRow && division
            ? {
                isLeader: (division.leaderIds ?? []).includes(detailRow.player.id),
                isSelf: detailRow.player.id === firebaseUser?.uid,
                // Leaders add leaders and step down; only an admin removes someone else,
                // and a division always keeps one leader.
                canRemove:
                  (division.leaderIds ?? []).length > 1 &&
                  (detailRow.player.id === firebaseUser?.uid || isAdminRole(viewer?.role)),
                registered: detailRow.player.isRegistered !== false,
                action: changeLeader,
                onChange: (leader: boolean) => void changeLeader.run(detailRow.player.id, leader),
              }
            : null
        }
        editStatus={editStatus}
        setEditStatus={setEditStatus}
        editEmail={editEmail}
        setEditEmail={setEditEmail}
        editPhone={editPhone}
        setEditPhone={setEditPhone}
        savePlayer={savePlayer}
        updateContact={updateContact}
        undoContact={undoContact}
        linkMatches={linkMatches}
        undoLink={undoLink}
        linkActionMessage={linkActionMessage}
        setLinkActionMessage={setLinkActionMessage}
        lastContactAction={lastContactAction}
        lastLinkAction={lastLinkAction}
        candidateMatchState={candidateMatchState}
        candidateMatches={candidateMatches}
        setCandidateMatchRefreshKey={setCandidateMatchRefreshKey}
        selectedMatchIds={selectedMatchIds}
        setSelectedMatchIds={setSelectedMatchIds}
      />

      <ConfirmDialog
        open={removeTarget !== null}
        title={
          removeTarget
            ? removeTarget.levelId
              ? `Remove ${removeTarget.row.player.displayName} from ${levelLabel(removeTarget.levelId)}?`
              : `Remove ${removeTarget.row.player.displayName} from ${adminSeason.name}?`
            : ""
        }
        message={
          removeTarget?.levelId ? (
            <>
              <p style={styles.confirmPara}>
                {removeTarget.row.player.displayName} comes out of {levelLabel(removeTarget.levelId)} for{" "}
                {adminSeason.name}, so they won&rsquo;t be in its new schedules. They stay on the roster in
                their other level.
              </p>
              <p style={styles.confirmPara}>Their match history and standings are kept.</p>
            </>
          ) : removeTarget ? (
            <>
              {removeTarget.viaSelect ? (
                <p style={styles.confirmPara}>
                  Choosing Unassigned takes a player off this season&rsquo;s roster.
                </p>
              ) : null}
              <p style={styles.confirmPara}>
                {removeTarget.row.player.displayName} comes off the {adminSeason.name} roster and out of
                every division level this season, so they won&rsquo;t be in new schedules.
              </p>
              <p style={styles.confirmPara}>
                Their match history and standings are kept. If they aren&rsquo;t on any other season
                in this division, they&rsquo;re also taken off the division.
              </p>
            </>
          ) : null
        }
        confirmLabel={removeTarget?.levelId ? "Remove from level" : "Remove player"}
        pendingLabel="Removing…"
        onConfirm={confirmRemoveFromRoster}
        onCancel={cancelRemove}
      />

      <ConfirmDialog
        open={removeReportTarget !== null}
        title={
          removeReportTarget ? `Remove ${removeReportTarget.messageSenderName}'s message?` : ""
        }
        message={
          removeReportTarget ? (
            <>
              <blockquote style={styles.reportQuote}>{removeReportTarget.messageContent}</blockquote>
              <p style={styles.confirmPara}>
                The message is deleted from the conversation for everyone, and this report and any
                other pending reports of it are resolved. This can&rsquo;t be undone.
              </p>
            </>
          ) : null
        }
        confirmLabel="Remove message"
        pendingLabel="Removing…"
        onConfirm={confirmRemoveReportedMessage}
        onCancel={() => setRemoveReportTarget(null)}
      />

      <ConfirmDialog
        open={rrConfirm !== null}
        tone={rrClearExisting ? "danger" : "primary"}
        title={
          rrPreview
            ? `Publish ${plural(rrPreview.length, "match", "matches")} to ${levelLabel(rrDivisionLevelId)}?`
            : "Publish schedule?"
        }
        message={
          rrPreview && rrConfirm ? (
            <>
              <p style={styles.confirmPara}>
                This creates {plural(rrPreview.length, "scheduled match", "scheduled matches")} for{" "}
                {adminSeason.name}, one round every {rrIntervalDays} days starting{" "}
                {new Date(rrConfirm.startAt).toLocaleDateString(undefined, {
                  weekday: "short",
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                })}
                . Players can still postpone or cancel individual matches.
              </p>
              {rrClearExisting ? (
                <p style={styles.confirmPara}>
                  It first deletes the round-robin matches published earlier for this level that are
                  still scheduled. Matches players arranged themselves are kept.
                </p>
              ) : null}
            </>
          ) : null
        }
        confirmLabel={
          rrPreview ? `Publish ${plural(rrPreview.length, "match", "matches")}` : "Publish schedule"
        }
        pendingLabel="Publishing…"
        onConfirm={confirmRrPublish}
        onCancel={() => setRrConfirm(null)}
      />
    </div>
  );
}
