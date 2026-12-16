# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Full-stack tennis league scoring application (currently at version 1.3.1, built on the `v1.0.0` baseline) with real-time scoring, ranking calculations, match report workflows, division/player management, feedback submission, and native wearable support (Apple Watch + Wear OS). pnpm + Turbo monorepo with a Next.js web app, Expo mobile app, Firebase client package, shared domain package, and Firebase backend.

**Prerequisites:** Node.js 22, pnpm 9.15.5+, Firebase CLI, and EAS CLI.

`.nvmrc` is the single source of truth for the Node version: every CI workflow reads it via `setup-node`'s `node-version-file`, so bumping the major means editing that one file. The declarations that cannot read it must be moved in step — the root and `firebase/` `engines.node` fields, `apps/web/package.json`'s `engines.node` (which is what Vercel reads, since `apps/web` is its root directory), and the four `node` pins in `apps/mobile/eas.json`. They drifted once already: EAS built on 20.19.2 and Vercel on 24.x while CI ran 22.


## Versioning

- Treat `v1.0.0` as the first functional/deployable repository baseline; a Git tag named `v1.0.0` should point at the baseline commit.
- The root `package.json` and all five workspace packages currently carry version `1.3.1` and are bumped together — never let them drift apart.
- Update README, SETUP, VERSION_1_BASELINE, CHANGELOG, and package/app version markers whenever a feature changes setup, deployment, data shape, or user-visible capabilities.

## Commands

### Monorepo (run from root)

```bash
pnpm install               # Install all dependencies (--frozen-lockfile in CI)
pnpm build                 # Build all packages in dependency order
pnpm dev                   # Start all dev servers in parallel
pnpm lint                  # Lint all packages (one flat config, eslint.config.mjs; see Key Conventions → Lint)
pnpm typecheck             # Type-check all packages
pnpm test                  # Run tests (currently @tennis/shared only)
pnpm clean                 # Remove all dist/build artifacts and node_modules
pnpm test:shared            # Alias for `pnpm --filter @tennis/shared test`
pnpm check:firebase-rules    # Static guard against dangerous Firestore/Storage rules patterns
pnpm check:mobile-codegen    # Run RN codegen over every autolinked native module (catches EAS-only failures)
pnpm backfill:season-level   # One-off script: backfill division season/level data in Firestore
pnpm backfill:profiles       # One-off script: backfill missing profiles/{uid} docs
pnpm migrate:membership-contacts  # One-off script: move email/phone copies off membership docs into memberContacts; dry run without --write
pnpm backfill:profile-contacts    # One-off script: fill profiles/{uid}.contactEmail/contactPhone from each player's contact preferences; dry run without --write
pnpm backfill:profile-divisions   # One-off script: fill profiles/{uid}.divisionIds from every division roster; dry run without --write
pnpm demo:seed               # Seed, reset (--reset), or remove (--remove) the sandbox demo league; dry run without --write (docs/demo-league.md)
```

### Native mobile (run from root, after `pnpm install`)

```bash
pnpm android:test            # Kotlin unit tests: score engine, ranking engine, Wear protocol
pnpm android:build           # :app:assembleDebug
pnpm android:release         # :app:bundleRelease
pnpm ios:test                # swift test for apps/mobile/ios/TennisKit (macOS or Linux, Swift 6)
pnpm ios:typecheck           # typecheck the iOS and watchOS app sources against the simulator SDKs (macOS only)
pnpm fixtures:mobile-contract  # regenerate fixtures/mobile-contract/engine-parity.json from @tennis/shared
```

The Gradle build resolves its React Native and Expo plugins through `node --print require.resolve(...)` in `android/settings.gradle`, so `node_modules` must exist before any `android:*` task or Gradle fails while evaluating the settings file.

### Filtered (single package)

```bash
pnpm --filter @tennis/shared test          # Run shared package tests
pnpm --filter @tennis/shared build         # Build shared package only
pnpm --filter @tennis/web dev              # Next.js dev server (port 3000)
pnpm --filter @tennis/mobile start         # Expo dev server
pnpm --filter @tennis/mobile android       # Run on Android device/emulator
pnpm --filter @tennis/mobile ios           # Run on iOS simulator
pnpm --filter @tennis/mobile build:android # EAS cloud build (Android)
pnpm --filter @tennis/mobile build:ios     # EAS cloud build (iOS)
```

### Single test file

```bash
cd packages/shared && pnpm test -- --testPathPattern="scoreEngine"
```

### Firebase local emulation

```bash
cd firebase && pnpm serve                  # Firestore :8080, Auth :9099, Functions :5001, Storage :9199, UI :4000
cd firebase && pnpm test:rules              # Rules smoke test plus the authenticated rules suite, in the emulator (used by CI)
cd firebase && pnpm test:functions          # Builds lib/index.js, then drives Cloud Functions handlers against the emulator (used by CI)
```

### Firebase deployment

```bash
firebase deploy --only firestore,storage          # Prefer the "Deploy Firebase rules" workflow (see CI)
pnpm --filter @tennis/firebase-functions deploy   # Functions only; uploads whatever lib/index.js the last build wrote, so run `build` first
pnpm --filter @tennis/firebase-functions build:targeted-deploy
```

### Branch cleanup

```bash
scripts/cleanup-branches.sh               # Dry run: lists merged local branches
scripts/cleanup-branches.sh --delete      # Deletes merged local branches
scripts/cleanup-branches.sh --remote      # Also prunes remote-tracking refs
```

## Architecture

### Monorepo layout

```text
apps/web/          # Next.js 16.3.8 web app (@tennis/web)
apps/mobile/       # Expo 57 / React Native 0.86 mobile app (@tennis/mobile), plus the
                   # in-progress native Kotlin (android/) and Swift (ios/) sources
packages/shared/   # Core business logic (scoring, ranking, types) — no framework deps (@tennis/shared)
packages/firebase-client/  # Firebase SDK wrapper with React hooks (@tennis/firebase-client)
firebase/          # Cloud Functions, Firestore rules, indexes (@tennis/firebase-functions)
```

Turbo enforces build order: `shared` → `firebase-client` → `web` / `mobile`. Always build `shared` first when making changes to it. The `typecheck` task also depends on `^build` (upstream dist must exist).

### Shared package — pure business logic

**`packages/shared/src/scoring/scoreEngine.ts`** is the scoring brain:

- `applyPoint(score: LiveScore, scorer: Player, format: MatchFormat_Config): ScoreResult` — pure function, no side effects.
- `createInitialScore(format: MatchFormat_Config): LiveScore` — creates a blank score for a given format.
- `formatScoreDisplay(score: LiveScore): string` and `formatGameScore(score: LiveScore): string` — display helpers.
- Handles 0-15-30-40-Ad-Deuce, tiebreaks (7-point win-by-2), set completion, match completion.
- `serviceSide` is the court the *next* point is served from: deuce after an even number of points in the game or tiebreak, ad after an odd number. After a tiebreak, the player who received its first point serves first in the next set. Both were wrong until October 2026 (the court never alternated within a game, and the next set's first server was wrong for tiebreak totals like 7-0 and 7-5), and the Kotlin and Swift ports carry the same fix.
- When `format.finalSetTiebreak` is `false`, the deciding set skips the tiebreak at 6-6 and plays advantage-set style (win by 2 games).
- `ScoreResult` shape: `{ nextScore: LiveScore, tips: TipTrigger[], matchWinner?: Player, setCompleted?: boolean, gameCompleted?: boolean }`.
- `ScoreResult.tips` is a `TipTrigger[]` — values: `'service_change' | 'tiebreak_start' | 'deuce' | 'advantage' | 'game_point' | 'set_point' | 'match_point' | 'new_set' | 'match_complete'`.
- All live score state flows through here — never mutate `LiveScore` directly.

**`packages/shared/src/scoring/rankingEngine.ts`**:

- `computeRankings(inputs: RankingInput[], headToHeads: HeadToHead[]): PlayerRanking[]` — sorted by matches won → sets won → games won → game differential → head-to-head.
- `computeDoublesRankings(inputs: DoublesTeamRankingInput[], headToHeads: HeadToHead[]): DoublesTeamRanking[]` — the same ordering applied to fixed partnerships. Both wrap one internal `rankEntities()` so the tiebreak order is defined once.
- `updateRankingWithMatchResult(existing, won, setsWon, setsLost, gamesWon, gamesLost): RankingInput` — helper to update a single player's running totals.
- `extractMatchTotals(sets): { p1Sets, p2Sets, p1Games, p2Games }` — derives set/game counts from a completed match's set array.

**`packages/shared/src/scoring/matchMoment.ts`** — `getMatchMoment(score, format)` describes the live match's current moment for the scoring screen's status pill: match, set, or break point, advantage, deuce, tiebreak, or a changeover, plus per-player `MP`/`SP`/`BP` flags. It returns tones, not colors; the mobile match screen maps tones to its palette. A player on 40 wins the game on the next point only when the opponent is below 40, which is what keeps deuce from reading as a break point. `changeEnds` is true only at the changeover itself.

**`packages/shared/src/scoring/recordedScore.ts`** — scores entered by hand rather than played point by point. `validateRecordedSets()` returns the user-facing error (or `null`); it accepts only a playable match: a set is won 6-0 to 6-4, 7-5, or 7-6 (`isValidRecordedSetScore()`), an advantage score past 7 only in the deciding set, a pro set to 8 only as a one-set match, at most three sets to the winner, and no set after the match was decided and `buildRecordedMatchScore()` builds the completed `LiveScore`; the web and mobile forms, the mobile score editor, `editMatchScore()`, and both recording callables all go through them, so the rules cannot differ between client and server. A set with `matchTiebreak: true` is a 10-point match tiebreak entered in points: it is valid only as the deciding set after split sets, and is stored as a 1-0 set with the points in `tiebreak` and `matchTiebreak: true` on the `SetScore`, which is what makes standings count it as one set and one game. `formatScoreDisplay()` renders it as `[10-8]`, and the Swift port does the same. `recordedSetsFromScore()` reverses the mapping for an editor, and `parseRecordedSetToken()` reads `6-4` or `[10-8]` for bulk import.

**`packages/shared/src/match/matchSides.ts`** — the side accessors every consumer should use instead of reading `player1Id`/`player2Id` directly. `Player` (`'player1' | 'player2'`) is a *side* label, not a person: singles carries one player per side, doubles carries two. `sidePlayerIds()`, `sideDisplayName()`, `sideOfPlayer()`, `opposingSide()`, `isDoublesMatch()`, `isMatchParticipant()`, `arePartners()`, and `canRespondToReport()` all fall back to the flat fields, so legacy singles documents with no `side1`/`side2` behave identically. `twoPlayerMatchType(levelMatchType)` is the `matchType` label for a new two-player match: `'singles'` in a singles level and nothing otherwise, because the record callables read `'doubles'` as a four-player request.

**`packages/shared/src/doubles/doublesTeam.ts`** — doubles team identity. `doublesTeamId(playerIds)` sorts the member ids and uses a length-prefixed encoding, so a partnership is stable, order-independent, and collision-safe even when user ids contain punctuation. Also `doublesTeamPlayerIds()`, `formatDoublesTeamName()` (`"Ann Smith / Bob Jones"`), and `doublesHeadToHeadId()` / `singlesHeadToHeadId()` (opaque ids scoped to division, season, and level, with distinct prefixes so both share the `headToHead` collection). Persisted documents retain explicit `playerIds` and competition fields; consumers must not parse document ids themselves.

**`packages/shared/src/scoring/queuedPoints.ts`** — points scored on mobile while the phone can't reach the server. `unappliedQueuedPoints(queue, lastPointId, recentPointIds)` drops every queued point up to the last one the match shows as applied (the server has those). `scoreMatchPoint` keeps the last `RECENT_POINT_IDS_LIMIT` (50) applied ids in `recentPointIds` and ignores a resent id found there (`isPointAlreadyApplied()`): checking only `lastPointId` applied a point twice once another device had scored after it, and `projectQueuedPoints()` plays the rest onto the stored score, stopping at match point. The mobile screen reads `lastPointId` from the match document rather than trusting replies, so the scoreboard is right whichever arrives first.

**`packages/shared/src/scheduling/playoffBracket.ts`** — pure single-elimination brackets. `createPlayoffSlots(seedIds)` pads to the next power of two (2 to 32 players), pairs seeds in standard order (`playoffSeedOrder()`: 1 v 8, 4 v 5, 2 v 7, 3 v 6), gives the empty places to the top seeds as byes, and resolves them. `recordPlayoffWinner()` records a slot's winner and moves them on (returning `null` for a repeat or a stranger), `readyPlayoffSlots()` lists slots whose players are known and that have no match yet, and `playoffRoundName()` gives "Final", "Semifinal", "Quarterfinal", "Round of 16". Slots live in a map keyed by `playoffSlotKey(round, slot)` (`r1s0`), because Firestore cannot store nested arrays. `publishPlayoffBracket` and the web preview both call `createPlayoffSlots()`, so the preview is the bracket created.

**`packages/shared/src/calendar/matchCalendar.ts`** — `buildMatchCalendarFile()` writes a one-event `.ics` (UTC times, a stable `UID` per match so a re-import after a postponement updates the event, a one-hour alarm, RFC 5545 escaping and line folding), plus `matchCalendarFilename()`. Also the reminder rules: `MATCH_REMINDER_LEAD_MS` (24 hours), `matchNeedsReminder()` (scheduled, starting within the lead, and `reminderSentFor !== scheduledAt`), and `formatMatchReminder()`, which says how long until the match rather than a clock time, since the server doesn't know the player's time zone.

**`packages/shared/src/tips/tips.ts`** — tip display logic consumed by UI layers.

**`packages/shared/src/profile/profileUtils.ts`** — availability-editor logic shared by both apps' profile screens: `createDefaultAvailabilitySlot()`, `addAvailabilitySlot()`, `updateAvailabilitySlot()`, `removeAvailabilitySlot()`, `cycleAvailabilitySlotDay()`, `validateAvailabilitySlots()`, `buildAvailability()`, and `buildUserProfileUpdates()`. Also `profileContactFields()`, the rule for what a player shares with their division (see "Players share contact details by choice" below).

**`packages/shared/src/roster/rosterImport.ts`** — roster-import parsing and the bulk-write concurrency helper used by the admin roster: `parseRosterPaste()`, `looksLikeEmail()`, `mapWithConcurrency()`, and `isFailure()`. `parseRosterPaste()` reads a comma-less line as an email when it looks like one (a pasted column of addresses is the common case; reading those as names creates un-inviteable placeholder accounts), tolerates `email, Name` as well as `Name, email`, and de-duplicates entries so two rows for one person cannot race two placeholders into existence. `mapWithConcurrency()` resolves per-item outcomes instead of rejecting, so one failed write never discards the ones that landed.

**`packages/shared/src/legal/privacyPolicy.ts`** — `PRIVACY_POLICY_SECTIONS`, `PRIVACY_POLICY_INTRO`, `PRIVACY_POLICY_LAST_UPDATED`: the single source of truth for the privacy policy copy, rendered identically by the mobile screen (`apps/mobile/app/privacy-policy.tsx`) and the public web page (`apps/web/app/privacy/page.tsx`) so the two never drift apart.

**`packages/shared/src/scheduling/roundRobin.ts`**:

- `generateRoundRobinSchedule(playerIds: string[], options?: { doubleRoundRobin?: boolean }): RoundRobinMatchup[]` — pure Berger/circle-rotation round-robin generator. Order-agnostic (pre-sort `playerIds` by ranking for seeded pairings); odd counts get a synthetic bye that rotates through the pool but never produces a matchup. `doubleRoundRobin` reruns the same rotation and mirrors it with sides swapped, continuing round numbers from where leg 1 ended.

**`packages/shared/src/types/`** — all shared types; import from `@tennis/shared`, never duplicate in apps:

- `match.ts` — `MatchSide` (`{ playerIds, displayName? }`), `TennisPoint`, `MatchFormat`, `MatchStatus` (`'proposed' | 'scheduled' | 'in_progress' | 'pending_report' | 'completed' | 'disputed' | 'cancelled'`), `MATCH_STATUS_METADATA`, `getMatchStatusMetadata`, `ServiceSide`, `Player`, `MatchFormat_Config`, `LiveScore`, `Match` (`source?: 'live' | 'manual' | 'schedule' | 'playoff'`, `playoff?: MatchPlayoff`, `reminderSentFor?`; the last two are written only by Cloud Functions), `DEFAULT_FORMAT`, etc.
- `ranking.ts` — `PlayerRanking`, `DoublesTeamRanking` (one row per fixed partnership), `HeadToHead` (whose `player1Id`/`player2Id` hold team ids on doubles records, tagged with `matchType`).
- `user.ts` — `UserRole`, `User`, `UserProfile`, `Availability`, `AvailabilitySlot`, `DayOfWeek`, `DAYS_OF_WEEK`, `DAY_LABELS`. `User` also carries `availability?: Availability`, `rankingSummary?` (a denormalized snapshot of the player's standings row in their active division's current season, written by Cloud Functions on every ranking recalc), `isAdminRole()` (admin or app developer, mirroring the rules' `isAdmin()`), `blockedUserIds?: string[]` (self-managed message-sender block list), and `accountDeleted?`/`deletedAt?` (set by the `deleteAccount` callable).
- `message.ts` — `Channel`, `Message`, `MatchReport`, `MessageReport`, `MessageReportReason` (`'harassment' | 'spam' | 'inappropriate' | 'other'`), `MessageReportStatus`.
- `division.ts` — the season/level/membership model as well as `Division`: `Season`, `SeasonHalf`, `SeasonStatus`, `DivisionLevel`, `DivisionSkillLevel`, `DivisionMatchType`, `DivisionMembership` (+ `DivisionMembershipRole`/`Status`/`Source`), and helpers `seasonId()`, `divisionMembershipId()`, `formatSeasonName()`, `currentSeasonForDate()`, `defaultSeasonOptions()`, `formatDivisionLevelName()`, plus the registration rule's helpers: `divisionLevelMatchType()` (a level with no `matchType` reads as singles), `levelIdsByMatchType()` (a player's level per match type from their season memberships, newest wins on legacy duplicates), and `matchTypesOfLevels()`.
- `invite.ts` — `Invite`.
- `feedback.ts` — `FeedbackCategory`, `SubmitFeedbackInput`, `SubmitFeedbackResult`.
- `export.ts` — `CsvExportType`, `CsvExportRequest`, `CsvExportResult`, plus the `escapeCsvValue()`/`toCsv()` helpers shared by the `exportDivisionCsv` callable and its callers.

### Firebase client package — SDK wrapper

**`packages/firebase-client/src/config.ts`** does multi-platform Firebase initialization:

- Reads `EXPO_PUBLIC_FIREBASE_*` (mobile) or `NEXT_PUBLIC_FIREBASE_*` (web) env vars.
- Handles SSR (isBrowser/isReactNative checks) and uses AsyncStorage for React Native persistence.
- Exports singletons: `app`, `db`, `auth`, `storage`, `functions`, `getMessagingIfSupported()`.
- The app and Auth are initialized in `firebaseApp.ts` and the Functions instance in `firebaseFunctions.ts`; `config.ts` re-exports both, so every caller shares one instance. Two lighter entries expose them without Firestore, Storage, or Messaging: `@tennis/firebase-client/auth` (`app`, `auth`, `useAuthUser`) and `@tennis/firebase-client/functions` (`functions`). The web `/login` and `/invite/accept` pages use them, which keeps about 180 KB gzipped off those pages. A new entry needs three edits: the `src/` file, `scripts/tsup-build.mjs`'s entry list, and the `exports` map in `package.json`, plus a path in `apps/web/tsconfig.json`, which Next resolves to source. Nothing an entry imports may reach `config.ts`, or the whole SDK comes back.

**`packages/firebase-client/src/collections.ts`** — typed Firestore collection/document refs and query helpers (`matchesCol`, `matchDoc`, `divisionMatchesQuery`, `completedDivisionMatchesQuery`, `divisionSeasonMatchesQuery` (one season of a division, newest first; uses the `divisionId, seasonId, createdAt desc` index and leaves out matches with no `seasonId`), `liveMatchesQuery`, `playerMatchesQuery`, `messageReportsCol`, `divisionMessageReportsQuery`).

**`packages/firebase-client/src/divisions.ts`** — division-related Firestore helpers, including `useDivisionLevels`, `useDivisionMemberships`, `useDivisionMemberContacts` (leader-only email and phone, keyed by user id), `upsertDivisionLevel`, `upsertDivisionMembership`, and `removeDivisionMembership`.

**Contact details never go on membership documents.** Every rostered player can read `divisions/{id}/memberships`, so a player's email and phone live in `divisions/{id}/memberContacts/{userId}` (`DivisionMemberContact`), which only the division's leaders and admins can read and only Cloud Functions write. `upsertMembershipDocument` writes the contact record and deletes the legacy `emailSnapshot`/`phoneSnapshot` fields on every write; detaching a player from the division deletes their record; `deleteAccount` scrubs both in every division the account was ever in (through a `memberships.userId` collection-group query, with a per-division fallback until that index is deployed). `scripts/move-membership-contacts.mjs` (`pnpm migrate:membership-contacts`) moved the copies that were already stored.

**Players share contact details by choice, on their profile.** Opponents need a way to arrange a match, so `profiles/{uid}` carries `contactEmail` while the player's `contactPreferences.allowEmail` is true and `contactPhone` while `allowSMS` is true. `profileContactFields()` in `@tennis/shared` is the rule, and it shares nothing for a roster placeholder (`isRegistered: false`, whose details a leader typed), a deleted account, or a merged one. Only the `syncProfileContact` trigger (`firebase/src/users/syncProfileContact.ts`, on every `users/{uid}` write) writes the two fields: the profile rule's client-writable list leaves them out, so a player can share only their own details and only through the preference switches. Division players read profiles, and `usePlayerContacts(userIds)` shows the other players' details to a participant on a proposed or scheduled match (web: Get in touch on the match page; mobile: Match options). `deleteAccount` clears both. `scripts/backfill-profile-contacts.mjs` (`pnpm backfill:profile-contacts`) filled them in for accounts that existed before the trigger, and keeps its own copy of the rule.

`useDivisionMemberships(divisionId, seasonId, divisionLevelId?, statuses?)` defaults `statuses` to `['active']`, which is what the round-robin schedulers want. **A roster view must pass `['active', 'waitlisted']`.** A waitlisted player left out of the snapshot has no `membership` on their row, so they render as Unassigned, are counted in the "no division" warning, show Status `Active` in the detail panel, and — because the waitlist-preserving branch in the assignment handlers reads `row.membership?.status` — get silently flipped back to `active` by their next assignment.

Both membership hooks also return `error` and `retry`. **An errored empty list is not a roster:** a roster view shows the error and blocks membership writes until the query loads, as both admin surfaces do, because a write made from an empty list turns waitlisted players active.

**`packages/firebase-client/src/moderation.ts`** — UGC moderation helpers: `reportMessage()`, `useDivisionMessageReports()` (pending reports for a division leader/admin's review queue), `resolveMessageReport()` (calls the `resolveMessageReport` callable to dismiss, or to remove the offending message and mark resolved), `blockUser()`/`unblockUser()` (writes to the caller's own `users/{uid}.blockedUserIds`).

**Push tokens** (`packages/firebase-client/src/hooks/useUser.ts`): `registerFcmToken()` writes nothing when the token is already registered and drops the oldest tokens at the rules' 20-token cap. Every sign-out path calls `signOutReleasingPushToken()`, which removes this device's token before signing out, so the next account on a shared device never receives the previous one's notifications. Server-side, `firebase/src/notifications/push.ts`'s `sendPushToUsers()` is the only sender: it batches at FCM's 500-token limit and prunes tokens FCM reports as permanently invalid.

**`packages/firebase-client/src/account.ts`** — `deleteAccountCallable()`, a thin wrapper around the `deleteAccount` Cloud Function callable.

**`packages/firebase-client/src/feedback.ts`** — `submitFeedback()`, the client wrapper around the `submitFeedback` Cloud Function. Apps call this; they never talk to GitHub directly.

**Feedback issues carry no personal data.** `firebase/src/feedback/submitFeedback.ts` writes only the `ISSUE_METADATA_KEYS` allow-list (source, path, platform, app version, and similar) into the issue, plus a `Feedback reference:` id. The sender's uid, division, and, only when they ticked "allow contact", their email and name go to `feedback/{id}` in Firestore, which the rules close to clients. Before opening an issue the function asks GitHub whether `GITHUB_REPO` is private and refuses (`failed-precondition`) if it isn't, since a player's note can carry anything they type. The web form's contact box starts unticked.

**Demo accounts stay inside the demo league.** `firebase/src/auth/demoAccount.ts`'s `isDemoAccount()` recognizes the `demo-` uid prefix and the `demo: true` claim `pnpm demo:seed` sets. `createDivision`, `sendInvite`, `addPlayerToDivisionByEmail`, and `submitFeedback` refuse them; `joinDivisionByCode` refuses a demo account in a real division and a real account in an `isDemo` division; `recordMatchOnBehalf` sends no email for them.

**`packages/firebase-client/src/schedule.ts`** — `previewRoundRobinSchedule()` (runs `generateRoundRobinSchedule()` from `@tennis/shared` entirely client-side, optionally pre-sorting by ranking, for an instant preview) and `publishRoundRobinSchedule()` (`httpsCallable` wrapper for the `publishRoundRobinSchedule` Cloud Function that actually writes the generated matches).

**Typed React hooks** in `packages/firebase-client/src/hooks/`:

- `useMatch` — real-time match subscription. `usePlayerMatches(uid, reloadKey)` subscribes to one player's own matches, newest first. Also exports `proposeMatch()`, `acceptMatchProposal()`, `declineMatchProposal()` for the scheduling workflow.
- `useRankings` — division rankings subscription. Uses the server's rows when they form one table (one season and level). Falls back to recomputing from completed matches (via `completedDivisionMatchesQuery` + `computeRankings`) when they are absent, or when no level filter is set and the season has several levels, since rows from different levels carry ranks from different tables. Zero-match roster rows come from the selected season's active memberships (narrowed to the level when one is set), never from the private `users` docs (readable only by leaders), and carry no stats; only a call with no `seasonId` falls back to every `profiles` doc in the division. Players move between divisions from one season to the next, so a profile's active division says nothing about which season's table they belong in: reading profiles listed Fall-only players in the Spring standings and the other way around. Doubles matches are skipped, since their results belong to the team standings, and so are guest matches, which `recalculateRankings` also leaves out because nobody but the recorder confirms them.
- `useDoublesRankings` — doubles team standings subscription over `divisions/{divisionId}/doublesRankings`, with the same client-side recompute fallback keyed on `doublesTeamId`.
- `useMessages` — channel/message subscription. It starts with the newest `MESSAGE_PAGE_SIZE` (50) messages, and `loadOlder()` widens the same live query by a page (`hasOlder`, `loadingOlder`). It widens rather than fetching older pages separately, because a separate page leaves a gap once new messages push its boundary out of the live window. Both conversation screens show a "Load older messages" control at the top and keep the reader's place when older messages arrive.
- `useUser` — user profile subscription. Also `usePlayerContacts(userIds)`, the email and phone each player shares on their profile, leaving out players with nothing to share or a profile the caller can't read.
- `usePlayoffBrackets(divisionId, seasonId)` (in `src/playoffs.ts`, with `publishPlayoffBracket()` and `cancelPlayoffBracket()`) — one season's brackets, sorted newest first on the device so the query needs no composite index.
- `useDivisionOptions` — the divisions a given user belongs to (also exported as the one-shot `getUserDivisionOptions()`), used by the division switchers on both apps.

Note that `useNotifications` (FCM setup and token registration) is **not** in this package — it lives in `apps/mobile/hooks/useNotifications.ts`, and the web equivalent is `apps/web/app/FcmProvider.tsx`.

All Firestore reads go through these hooks; all writes go through operations exported from `collections.ts` and `divisions.ts`. Never call Firestore directly from apps.

### Cloud Functions — data pipeline

**`firebase/src/matches/matchFunctions.ts`**:

- `onMatchUpdate` (Firestore trigger) fires on every match write:
  - Match proposed (new doc with `status: 'proposed'`) → FCM notification to opponent.
  - Proposal accepted (`proposed` → `scheduled`) → FCM notification to proposer.
  - Proposal cancelled (`proposed` → `cancelled`) → FCM notification to proposer.
  - Report submitted → FCM notification to opponent.
  - Report confirmed → calls `recalculateRankings()` (reads the completed matches of the confirmed match's season, recomputes via `computeRankings()` from `@tennis/shared`, writes `divisions/{divId}/rankings/{rankingId}`, `headToHead/{h2hId}`, and a denormalized `rankingSummary` on `users/{userId}`). Completed **doubles** matches are diverted to a second pass that accumulates per fixed partnership and writes opaque ranking ids under `divisions/{divId}/doublesRankings`. Singles and doubles standings and head-to-head tiebreaks are both bucketed **per season and division level**; singles rows carry `seasonId`, `divisionLevelId`, and `matchType: 'singles'`, and only players with a counted result in a bucket get a row. The two ranking collections are pruned independently; head-to-head records for both share the `headToHead` collection under collision-safe ids scoped by division, season, and level.
  - The recalculation writes **only** `rankingSummary` back to `users/{uid}`, and skips players whose active division is another one. It used to also write `divisionId` and delete `mergedIntoUserId` on every ranked player, which re-attached removed players, flipped multi-division players' active division, and revived merged placeholders. Player ids are authoritative: a match is never skipped because its stored name differs from the player's current display name.
  - Notifications and recalculation are independent within `onMatchUpdate`: a write can need both, and a failed send is logged rather than thrown.
  - Report disputed → FCM notification to division leader.
- `resolveDisputedReport` — HTTPS callable; division leaders resolve disputed reports.
- `recalculateDivisionRankings` — HTTPS callable; leaders/admins manually trigger ranking recalculation.
- Rankings are **never** incrementally updated — always recomputed from scratch.
- **A trigger-driven recalculation is scoped to one season.** `onMatchUpdate` passes the match's `seasonId`, and the pass then reads only that season's completed matches and rewrites and prunes only that season's rankings, doubles rankings, and head-to-head records; a result that moves between seasons recalculates both. `rankingSummary` describes the active season, so a pass scoped to another season leaves every summary alone. A completed match with no `seasonId` counts in the active season and no query can find it, so the active season is scoped only while the division's `rankingsUnseasonedMatchCount` (written by every whole-division pass) is `0`; until then, and for a match with no `seasonId`, the pass covers the whole division. The callables, invite acceptance, and roster changes still recalculate the whole division.

**`firebase/src/matches/doublesFunctions.ts`** — `createDoublesMatch` HTTPS callable; creates a `proposed` or `scheduled` doubles match between two fixed partnerships, and the caller must be one of the four players. Doubles creation is server-side rather than a direct client write because the `allow create` rule pins `playerIds` to a two-element array and validating four players' division membership in rules would exceed the per-request document access limit.

**`firebase/src/matches/doublesSides.ts`** — `buildDoublesMatchFields()` validates two side rosters (two distinct players each, all four in the division) and derives the whole doubles document shape; `validateDoublesCompetition()` validates the season/level and active memberships; `requestsDoubles()` detects a doubles payload. Shared by `createDoublesMatch`, `recordHistoricMatch`, and `recordMatchOnBehalf` so all three write identical documents.

**`firebase/src/matches/matchLevel.ts`** — fills a singles result's missing `divisionLevelId` with the one level every player is rostered in that season (or, when they share a singles and a doubles level, the singles one) (`inferMatchDivisionLevel()` per call, `loadDivisionLevelResolver()` for a whole-division pass). `recordHistoricMatch` and `recordMatchOnBehalf` use it when the client sends no level, and `recalculateRankings` with `normalizeMatches` (the admin Rebuild rankings tool) uses it to repair completed results saved without one. A result with a season but no level is invisible to every level filter and ranks in a bucket no level's standings read, so the web forms also refuse to save one when the season has levels.

**`firebase/src/reports/generateReport.ts`** — Firestore trigger on match completion; generates a PDF report via `pdf-lib` and stores it in Cloud Storage.

**`firebase/src/messaging/onNewMessage.ts`** — Firestore trigger on new message creation; updates channel `lastMessage` and sends FCM push notifications to channel participants.

**`firebase/src/auth/onUserCreated.ts`** — `identity.beforeUserCreated` trigger that creates a default user document in Firestore when a new user authenticates. It rejects any email outside the `ALLOWED_EMAIL_DOMAIN` param, and rejects every sign-up while that param is blank. Blocking functions need Google Cloud Identity Platform on the project, and the targeted deploy workflow does not ship this one. Without it, sign-up writes no `users/{uid}`; the web profile page creates one through `ensureOwnUserDocument()` (`packages/firebase-client/src/hooks/useUser.ts`), the recovery create the users rules allow.

**`firebase/src/divisions/divisionFunctions.ts`** — division/player management callables: `createDivision`, `joinDivisionByCode`, `addPlayerToDivisionByEmail`, `addDivisionMemberPlaceholder`, `mergeDivisionPlayerRecords`, `updateDivisionPlayerEmail`, `upsertDivisionLevel`, `upsertDivisionMembership`, `removeDivisionMembership`, `backfillDivisionSeasonLevel`, `backfillMissingProfiles` (repairs `profiles/{uid}` docs missing due to a past gap in the invite/add-by-email write paths), `exportDivisionCsv`.

**Profile visibility.** A player reads another player's `profiles/{uid}` when the other player's `divisionId` is the reader's active division, when the reader's active division is in the other's `divisionIds`, or when the two `divisionIds` lists share a division. A `list` query must test the document's own fields (`divisionId`, or the reader's active division `in` `divisionIds`), for the same reason as the division rule that follows. `searchDivisionPlayers()` runs both queries and merges them. Direct-message creation and message reports accept a player in any division the caller is rostered in, not only the active one.

**Division visibility.** App developers and admins read every division; anyone else reads the divisions they lead or play in (a past season's membership keeps a player in `playerIds` until they are taken off every season's roster) plus their own active division. The `divisions` rule is split: `get` may use `get()`-based helpers, but `list` must test `resource.data.leaderIds`/`playerIds` directly, because a query cannot run a `get()` of the documents it returns. A single read rule once denied every non-admin `leaderIds`/`playerIds` query.

**Leader-side callables never roster a registered account that hasn't joined the division.** Any verified account can lead a division of its own (`createDivision`), so `mayRosterAccount()` lets a leader roster only accounts already in the division (in `playerIds`/`leaderIds`, or whose active division it is) and placeholders created in it; admins are exempt. `findRosterTargetByEmail()` gives an address that belongs to an account outside the division a placeholder, exactly as for an address nobody has signed up with, so adding a player never reveals who has an account; the account takes the placeholder over through `acceptInvite` or `joinDivisionByCode` (`claimPlaceholderByEmail`). `addPlayerToDivisionByEmail` refuses both cases with the same `failed-precondition`, and `upsertDivisionMembership` by `userId` refuses an outside account.

**Leader-side callables never move a registered account between divisions.** Adding a player (by email, by uid, by merge, or by membership) puts them on the roster, but sets `users/{uid}.divisionId` only when the account has no active division yet or already names this one: leaders can read the private user doc of anyone whose `divisionId` names their division, so moving an account would hand over its email, phone, and push tokens. Joining another division is the account owner's call (an invite or a join code). Likewise only unregistered placeholders have their email or phone edited by `updateDivisionPlayerEmail`, `upsertDivisionMembership`, or `mergeDivisionPlayerRecords`. `createDivision` raises a `player` to `division_leader` but never demotes an admin or app developer, and stores the email from the sign-in token, not the request. `acceptInvite` hands a matching placeholder's matches and memberships to the new account (`transferPlaceholderRecords`) before marking it merged.

`upsertDivisionMembership` requires a `divisionLevelId` — there is no "assign to no level" write. `removeDivisionMembership` is the counterpart (pass `divisionLevelId` to take a player out of one of their two levels and leave the other): it sets a season's **rostered** memberships (`active` *and* `waitlisted`; all levels, or one when `divisionLevelId` is supplied) to `status: 'removed'` instead of deleting them. Keeping the document preserves the audit trail and leaves historical records that reference it resolvable. A player with no rostered membership in *any* season of the division reads as **Unassigned** on the admin roster. One rostered only in another season is not on this season's roster at all (`useDivisionRosteredSeasons()` tells the two apart): the web roster lists them under the **Other seasons** filter, where assigning a level carries them into the selected season, and neither app counts them in the unassigned warning.

Three details are load-bearing:

- **A player holds at most one rostered membership per match type per season**: one singles level and one doubles level can sit side by side (Beginner Singles and Intermediate Doubles, say). Writing a membership is a move within its level's match type and an addition across match types.
- **Archiving lives in `upsertMembershipDocument`, not in one callable.** Every write path (`upsertDivisionMembership`, `addDivisionMemberPlaceholder`, `backfillDivisionSeasonLevel`, `transferPlaceholderRecords`) retires the player's other rostered memberships for the season *of the same match type* (and any whose level is gone or in another season) before writing the new one. When that pass lived only in `upsertDivisionMembership`, the other two could leave a player holding two live memberships in one table, which rendered them twice on the admin roster under the same React key. It once retired every other membership for the season, which made a second registration impossible: adding a player to a doubles level took them out of singles.
- **`ROSTERED_MEMBERSHIP_STATUSES` is the filter, never `status == 'active'`.** Querying only `active` made waitlisted memberships invisible to both the archive pass and the remove pass, so a waitlisted player could be neither moved nor taken off the roster.
- **Removal detaches the player from the division when nothing is left.** After archiving, if the player holds no rostered membership in *any* season of the division, they are removed from `divisions.playerIds` and their `users/{uid}.divisionId` is cleared (only when it still names this division). Without that, the admin roster — which builds rows from `playerIds` and from `users` where `divisionId` matches — re-renders them immediately as an unassigned row, so "Remove" appeared to do nothing but raise the unassigned warning. The callable returns `{ removed, detachedFromDivision }`; a `removed` of `0` means the player was already off the roster and callers should say so rather than silently succeeding. Players with historical rankings still surface on the roster through the rankings fallback, by design — their match history is kept.

**`firebase/src/divisions/leadershipFunctions.ts`** — three callables for multi-division roles:

- `setDivisionLeader({ divisionId, userId, leader })`: a leader or admin adds a rostered, registered account to `leaderIds` (raising its role to `division_leader`), or removes one. A leader may remove only themselves; an admin may remove anyone. The division always keeps one leader, the role drops to `player` once the account leads no division, and an admin's or app developer's role is never changed. **Leadership is `leaderIds`; `users.role` only decides what the UI offers.** Every leader control in both apps goes through `canManageDivision(division, uid, role)` in `@tennis/shared` (admin, or in that division's `leaderIds`), never through `role === 'division_leader'`, which offered a leader of one division the controls on every division's matches.
- `setActiveDivision({ divisionId })`: the account switches its own active division (`users` and `profiles` `divisionId`) to one whose roster holds it; admins may pick any non-demo division. Both apps' Profile screens call it, and the web dashboard and Matches pages show `DivisionSwitcher`.
- `setDivisionCurrentSeason({ divisionId, seasonId | null })`: a leader or admin sets or clears `divisions.activeSeasonId`, then recalculates the division's rankings. `divisionCurrentSeason(division)` in `@tennis/shared` returns that season or, without one, `currentSeasonForDate()`. **Every season default uses `divisionCurrentSeason()`, never `currentSeasonForDate()` alone**, so a leader can hold a season open past June 30 or December 31. Season pickers use `seasonOptionsWithData()` with the division's level seasons and `activeSeasonId`.

**`firebase/src/divisions/syncProfileDivisions.ts`** — `onDocumentWritten('divisions/{divisionId}')`, retried. It diffs the roster (`playerIds` ∪ `leaderIds`) and keeps `profiles/{uid}.divisionIds` in step with `arrayUnion`/`arrayRemove`, skipping accounts with no profile. The profile read rules use that field, so players who share any division read each other's profiles even when their active divisions differ. `scripts/backfill-profile-divisions.mjs` (`pnpm backfill:profile-divisions`, dry run without `--write`) fills it in for existing profiles.

When a player is taken off their active division's roster, `detachPlayerFromDivision` moves `users`/`profiles` `divisionId` to another division whose roster still holds them, or to `null` when there is none. `acceptInvite` adds the player to the division chat, as `joinDivisionByCode` does. A dispute or appeal whose division has no leader who stayed out of the match notifies the league's admins (`leagueAdminIds()` in `matchFunctions.ts`).

**`firebase/src/users/sendInvite.ts`** — invite callables: `sendInvite`, `getInvitePreview`, `acceptInvite`.

**`firebase/src/users/deleteAccount.ts`** — `deleteAccount` HTTPS callable; the signed-in user deletes their own account. Blocks the call with `failed-precondition` if the caller currently leads a division (leadership must be transferred first). Scrubs PII from `users/{uid}` and `profiles/{uid}` (display name replaced with "Deleted User", email/phone/avatar/availability/FCM tokens cleared, `accountDeleted: true` set) rather than deleting the docs outright, so historical match/ranking records that reference the uid keep resolving instead of dangling; removes the uid from every division's `playerIds`, archives its rostered memberships, deletes its `memberContacts` records and any legacy contact copies on its memberships in every division, and removes it from division group chats (direct conversations are kept); then deletes the Firebase Auth user via the Admin SDK.

**`firebase/src/messaging/moderationFunctions.ts`** — `resolveMessageReport` HTTPS callable; a division leader or admin dismisses a pending report, or removes the reported message and resolves it (with any other pending reports of the same message). Removal runs server-side because the rules cannot authorize a leader to delete from a direct conversation, which carries no `divisionId`.

**`firebase/src/matches/scheduleFunctions.ts`** — `publishRoundRobinSchedule` HTTPS callable; division leaders/admins generate and publish a round-robin fixture list. Validates every supplied `playerId` belongs to the division (same check `recordMatchOnBehalf` uses), runs `generateRoundRobinSchedule()` from `@tennis/shared`, and bulk-writes each matchup as a `Match` doc with `status: 'scheduled'` and `source: 'schedule'` directly (not `proposed`) since the leader has scheduling authority — players can still postpone/cancel individual fixtures afterward. `clearExisting` only deletes previously-generated (`source: 'schedule'`) scheduled matches for that division/season/level, never matches players scheduled themselves.

**`firebase/src/matches/reminderFunctions.ts`** — `sendMatchReminders`, scheduled every hour (UTC). It queries matches by a `scheduledAt` range alone, which the automatic single-field index serves, filters with `matchNeedsReminder()`, claims each match in a transaction by writing `reminderSentFor: scheduledAt`, and sends each player their own push (`type: 'match_reminder'`). A failed send is logged, not retried, since the claim is already written. Postponing changes `scheduledAt`, which makes the match due again.

**`firebase/src/matches/playoffFunctions.ts`** — `publishPlayoffBracket` (leader or admin; seed order in `playerIds`; singles levels only, decided by the stored level as the round-robin callable does) writes `divisions/{divisionId}/playoffBrackets/{bracketId}` and the matches for every ready slot in one transaction. Playoff matches carry `source: 'playoff'`, `isDivisionMatch: false` (so neither the server recalculation nor the `useRankings` fallback counts them), and `playoff: { bracketId, round, slot, totalRounds }`. `onPlayoffMatchUpdate` (`onDocumentUpdated`, separate from `onMatchUpdate` so a bracket failure cannot hold up standings) runs `advancePlayoffBracket()` when a playoff match first becomes `completed`: it checks the slot recorded this match id, records the winner, creates the next ready match, and sets `championId` and `status: 'completed'` after the final. Only the first confirmation of a slot counts; an appeal that later flips the winner is logged, not applied. `cancelPlayoffBracket` cancels unplayed `scheduled`/`proposed` playoff matches and marks the bracket `cancelled`. `resolvePlayoffSlot` (leader or admin) settles one undecided slot without a result: `walkover` records the chosen player as the winner (`walkover: true` on the slot), cancels the slot's match if it is unplayed, and advances the bracket as a confirmed result would; `recreate` creates a new match for a slot whose match was cancelled or deleted. Players cannot cancel a playoff match (`isCancellationUpdate` refuses any match carrying `playoff`), because the bracket advances only when the slot's match completes. `onPlayoffMatchUpdate` sets `retry: true`, which is safe because a slot that already recorded its winner is ignored. Merging a placeholder (`transferPlaceholderRecords`, or a whole-account `mergeDivisionPlayerRecords`) also rewrites every unfinished bracket that names it through `replacePlayoffPlayer()`, or the bracket would refuse the merged account's wins. Notification types: `playoff_match_ready`, `playoff_completed`. The rules pin `playoff` against leader edits, since the trigger advances whoever wins a match that carries it.

**`firebase/src/health/health.ts`** — `health` and `readiness` HTTP endpoints for uptime/deploy checks.

### Auth flow

**Web**: Firebase email/password authentication is handled on the client in `apps/web/app/login/page.tsx`. After sign in/sign up, the page posts the Firebase ID token to `/api/auth/login`; `next-firebase-auth-edge` middleware intercepts that route and sets the `tennis-auth` httpOnly session cookie (max age 12 days). Unauthenticated protected requests redirect to `/login`, carrying the original path and query in `next` for GET/HEAD page requests. `apps/web/lib/safeNextPath.ts` validates `next` in the middleware, the login page, and verify-email; never follow a `next` value without it; logout is handled by `/api/auth/logout`. `middleware.ts`'s `matcher` excludes `login`, `invite/`, `privacy`, `delete-account`, `robots.txt`, `sitemap.xml`, `auth/`, and a handful of `api/*` routes (`api/health`, `api/readiness`, `api/functions/`, `api/auth/logout`) from the auth check — any future public-facing page or crawler-facing file must be added to that exclusion list or it will silently redirect signed-out visitors (and every crawler) to `/login`.

**Email verification** is required. `isAuth()` in `firestore.rules` and the Storage rules require `email_verified`, and every callable except `deleteAccount` and `getInvitePreview` starts with `assertVerifiedEmail()` (`firebase/src/auth/verifiedEmail.ts`). An unverified account can read and edit only its own `users/{uid}` document (`isOwnAccount()`). Both apps send the verification email at sign-up and hold an unverified account on a verify-email screen (web `/verify-email`, via `EmailVerificationGate` in the root layout; mobile `(auth)/verify-email`, via `AuthGate`). `useAuthUser()` exposes `emailVerified` and listens with `onIdTokenChanged`, because verifying mutates the same user object; `refreshEmailVerification()` reloads the user and forces a new ID token, since the rules read the claim from the token. Any new callable must call `assertVerifiedEmail()` too.

**Mobile**: Firebase email/password authentication is handled in `apps/mobile/app/(auth)/login.tsx`. `AuthGuard` in `apps/mobile/app/_layout.tsx` enforces: auth → division selection → tutorial → main tabs. State lives in Zustand (`apps/mobile/store/appStore.ts`): `{ user: User | null, divisionId: string | null }`.

### Web routes (`apps/web/app/`)

```text
page.tsx               # Root redirect
layout.tsx             # Root layout. Mounts shared/SessionServices.tsx, which loads FcmProvider and EmailVerificationGate on demand and skips them on lib/publicPaths.ts's PUBLIC_PATH_PREFIXES,
                       # so public pages never load the Firebase SDK. Nothing else in the root layout may import @tennis/firebase-client; a new public page goes in that list and the middleware matcher
login/                 # Login page
dashboard/             # Main dashboard
matches/               # Matches list + [id]/ match detail (includes Pending/Awaiting/Upcoming scheduling sections)
messages/              # Messaging (includes per-message report/block actions)
profile/               # User profile (includes availability editor, blocked users list, account deletion)
admin/                 # Admin panel (Roster / Divisions / Tools tabs; season is page-level context)
feedback/              # Feedback submission form
invite/accept/         # Invite code acceptance
onboarding/tutorial/   # Onboarding tutorial
onboarding/division/   # Division creation / join-by-code onboarding
verify-email/          # Holds a signed-in, unverified account until its email is verified
privacy/                # Public privacy policy page (excluded from the auth middleware matcher — must render for signed-out visitors)
delete-account/         # Public account-deletion instructions, the web link Google Play asks for (also excluded from the matcher and listed in PUBLIC_PATH_PREFIXES)
api/auth/login/        # Session-cookie login endpoint intercepted by auth middleware (route.ts fallback returns 401)
api/auth/logout/       # Logout handler (route.ts)
api/health/            # Health check endpoint
api/readiness/         # Readiness check endpoint
api/functions/add-division-member/  # Server-side proxy (Admin SDK auth) to the division-member-placeholder callable
api/firebase-messaging-sw/          # Firebase Cloud Messaging service worker route
robots.ts              # Generated /robots.txt
sitemap.ts             # Generated /sitemap.xml
FcmProvider.tsx        # Web FCM setup/token registration (loaded by shared/SessionServices.tsx)
shared/                # Cross-page UI: AppNav, StatusBadge, ViewModeToggle, viewMode.tsx, PlayerSlotPicker, motion.tsx (AnimatedDiv, LoadingBlock), celebrate.ts (score-confirmed confetti),
                       # and the design-system pieces exported from ui.ts (tokens, Button, Dialog, ConfirmDialog/useConfirm, InlineAlert, useAnnounce, Empty/Error/DataState, useAsyncAction); see shared/README.md
template.tsx           # Wraps every page in the `page-enter` fade (keyframes in globals.css)
```

### Mobile routes (`apps/mobile/app/`)

Uses Expo Router with file-based group routing:

```text
(auth)/          # Auth group (login/signup and verify-email screens)
(onboarding)/    # Onboarding group
(tabs)/          # Main tabbed navigation (matches list includes scheduling; profile includes availability editor and a Privacy Policy link; admin includes the round-robin scheduler entry point)
match/           # Match detail screens
conversation/[channelId].tsx  # One conversation (messages, composer, report/block), pushed on the root stack from the Messages tab or a message notification; body is components/messages/ChannelView.tsx
round-robin-scheduler.tsx  # Admin-only: generate/preview/publish a round-robin fixture list for a season + division level
privacy-policy.tsx  # Static privacy policy screen, content shared with the web page via @tennis/shared
feedback.tsx     # Feedback form; submits through the submitFeedback callable
```

### Mobile UI building blocks

`apps/mobile/theme/` holds the tokens (`lightColors`/`darkColors`, `MIN_TOUCH_TARGET`: 48 on Android, 44 on iOS) and the primitives screens use: `Button` (with `pending`), `InlineAlert`, `EmptyState`, `ErrorState`, `LoadingState`, `useAsyncAction`, `confirmDestructive`/`confirmAction`, and `announce`. `components/BottomSheetModal.tsx` is the sheet primitive (drag-to-dismiss through the sheet's own close handler, a fade under Reduce Motion, `fillColor` for the home-indicator inset); every sheet still needs a visible Close or Cancel. A `KeyboardSafeView` under a stack header passes `useHeaderHeight()` from `expo-router/react-navigation` on iOS (`@react-navigation/elements` is a different context). The live scoring screen uses `expo-haptics` on iOS and the Vibration API on Android. `apps/mobile/components/README.md` is the guide. Use `textMuted`, not `textSubtle`, for small text, and `useStatusTextColors()` rather than `getMatchStatusMetadata().color` for status text.

**Colors follow the device's light or dark setting, so no screen holds a static color.** Styles that read the palette are `makeStyles((colors) => StyleSheet.create({...}))` hooks called inside the component, and inline colors come from `useColors()` (both in `theme/scheme.ts`). There is no static `colors` export, so a module-level `StyleSheet` reading the palette fails typecheck. The two palettes share keys: `primary` lightens in dark mode so it reads as text (with dark `onPrimary`), while `brand`/`onBrand` stay deep Clubhouse Green and white for headers and the brand mark. The scoreboard's `SB` palette is dark in both schemes and stays static.

**Tablets run the app in portrait.** iOS sets `supportsTablet` and `requireFullScreen` (iPad multitasking would otherwise demand every orientation), and the Android activity carries the API 36 large-screen orientation opt-out. On a wide window content centers at a max width through `useContentWidth()` / `ScreenContainer` (`theme/layout.tsx`: 720 for forms and lists, 960 for the standings table, 640 for sheets), which returns `undefined` on phones so phone layouts are unchanged. Give any new screen's scroll content and full-width bars `useContentWidth()`.

**`AppIcon` needs an Android mapping for every SF Symbol name.** `expo-symbols` draws nothing on Android for a bare SF Symbol name, so `ANDROID_SYMBOLS` in `components/AppIcon.tsx` maps each name the app uses to a Material Symbol. A name missing from that table renders as a blank space on Android.

### Live-scoring screen (mobile)

`apps/mobile/app/match/[id].tsx` owns the data and handlers (`useMatch`, `scorePoint`, undo, reports, and Wear sync). The presentation lives in `apps/mobile/components/live-scoring/`:

- `ScoreboardSurface` is the split scoreboard. Each player's row is the tap target, with a status band between the rows driven by `getMatchMoment()`. It renders read-only for spectators and before or after the match.
- `ScoreboardSetup` is the pre-match surface.
- `PointTypeSheet` is the advanced-stats chooser.
- `scoreboardTheme.ts` holds the `SB` palette, the band tones, and `useScoreboardFonts()`.

The screen hides the stack header and draws its own top bar.

**Offline scoring.** `hooks/useQueuedPoints.ts` keeps points whose `scoreMatchPoint` call failed for a connection reason (`isRetryableScoringError()`: no code, `unavailable`, `deadline-exceeded`, `internal`, `unknown`, `resource-exhausted`) in AsyncStorage under `queued-points:<matchId>`, and sends them oldest first, one at a time, with backoff and on returning to the foreground. Once one point is queued, every later tap queues behind it so the order holds. A watch tap that arrives while the screen's own point is in flight is queued too (with the watch's `eventId` as its point id), and `useQueuedPoints`'s `hold` keeps the queue from sending until that point lands, so the watch point can't overtake it; the queue is ordered by tap time (`queuedAt`). The screen renames the document `storedMatch` and builds `match` as the projection (`projectQueuedPoints()`), with an `undoSnapshot` pointing at the score before the newest queued point; undo with a queue drops that point locally, and only `undoLastPoint(id, storedMatch)` ever writes. A tap waits `LIVE_POINT_TIMEOUT_MS` (10 seconds) through `scorePoint()`'s `timeoutMs` before falling back to the queue. A queue the server refuses for good, or one whose match ended on another device, is dropped with an alert that says how many points were lost.

Barlow Condensed ships through `@expo-google-fonts/barlow-condensed`, but only three weights are loaded, each `require`d by file path. Importing the package index would pull all eighteen TTFs into the bundle. Use `font(loaded, weight)` instead of setting `fontFamily` directly, so text falls back to a system weight until the fonts load.

### Match scheduling and report workflow

Matches progress: `proposed` → `scheduled` → `in_progress` → `pending_report` → `completed` (or `disputed`; cancelled proposals/matches use `cancelled`). About a day before a scheduled match `sendMatchReminders` pushes a reminder to both sides, and both apps offer the scheduled match as an `.ics` calendar file (web: Add to calendar on the match page; mobile: Match options):

1. Proposer calls `proposeMatch()` — creates a match with `status: 'proposed'`, sends FCM to opponent.
2. Opponent calls `acceptMatchProposal()` (→ `scheduled`) or `declineMatchProposal()` (→ `cancelled`). Proposer can also withdraw via `declineMatchProposal()`.
3. Players set weekly preferred play times (`Availability`) on their profile pages; this is advisory and shown to opponents when proposing.
4. Once started, winner calls `submitMatchReport()` — sets status to `pending_report`, sends FCM to opponent.
5. Opponent calls `confirmMatchReport()` or `disputeMatchReport()`.
6. Confirmed → `onMatchUpdate` trigger recalculates rankings and generates PDF report.
7. Disputed → division leader resolves via `resolveDisputedReport()` callable.
8. Unanswered for 48 hours → confirmed automatically. `onMatchUpdate` stamps `reportSubmission.confirmationDeadline` from the server clock when a report is submitted (`submittedAt` is the submitter's device clock and is never trusted for this), and the scheduled `autoConfirmExpiredReports` (`firebase/src/matches/appealFunctions.ts`, once a day at 00:00 UTC, so up to 24 hours after the deadline) confirms reports past it with `autoConfirmed: true` and no `confirmedBy`. After the deadline the rules (`isReportWindowClosed`) still let the opposing side confirm, but block disputes, participant edits, undo, and resubmission. `isReportWindowClosed()` in `packages/shared/src/match/reportWindow.ts` is the client copy.
9. Any later change to a confirmed result goes through an appeal: a participant calls `requestMatchAppeal()` (reason, optional corrected sets), which writes `match.appeal` with `status: 'pending'`; a division leader or admin who did **not** play in the match calls `decideMatchAppeal()`. Approving saves the corrected score (the match stays `completed`, and dropping `reportUrl` makes `generateMatchReport` rebuild the PDF); rejecting leaves the result unchanged. One appeal per match, so a rejection is final. Only the callables write `appeal`; leaders can still edit a match directly through the leader rule, as before.

### Doubles matches and team rankings

A doubles match is four players in two **fixed partnerships**. There is no team collection and no team registration: a team is identified by `doublesTeamId(playerIds)` — the sorted pair of its members' user ids — so the same pairing accumulates onto one standings row per season.

Document shape (singles matches are unchanged and carry no `side1`/`side2`):

```text
matchType: 'doubles'
side1: { playerIds: [uidA, uidB], displayName: "Ann Smith / Bob Jones" }
side2: { playerIds: [uidC, uidD], displayName: "Cara Lee / Dan Ruiz" }
player1Id: uidA            // each side's first member, so existing indexes/rules/queries keep working
player2Id: uidC
player1Name / player2Name  // mirror the team display name, so renderers that read the flat fields are correct
playerIds: [uidA, uidB, uidC, uidD]
```

Consequences worth knowing before changing this code:

- `Player` (`'player1' | 'player2'`) is a **side** label. The score engine treats it as opaque, so `scoreEngine.ts` needs no doubles-specific code and `LiveScore` is unchanged — which is also why neither wearable module has to change.
- Serving is tracked at **side** level only. There is no per-partner serve rotation and no receiver-court tracking.
- Because the team name is mirrored into `player1Name`/`player2Name`, most display code is correct without modification. What genuinely needs side awareness is participant checks (`isMatchParticipant`), the proposal inbox filters (`sideOfPlayer`), and report confirmation (`canRespondToReport`).
- A report is confirmed by the **opposing side** — never by the submitter or their partner. Enforced in `firestore.rules` (`isOpposingSideOfSubmitter`) and mirrored in both apps.
- Guests are singles-only: a team standing needs four resolvable accounts.
- Round-robin scheduling does not support doubles. `publishRoundRobinSchedule` rejects a doubles level with `failed-precondition`, and both admin surfaces disable the generator for one.
- Doubles matches create doubles standings only; the singles ranking fallback in `useRankings` skips them.
- Doubles ranking/head-to-head document ids are opaque. Never split or construct them outside the shared helpers. If their encoding or bucket dimensions change, document the rollout and recalculate every affected division so stale documents are pruned.
- **`matchType` is a label, never the discriminator.** It is stamped from the division level onto every match created in it, so an ordinary two-player match inside a "Beginner Doubles" level carries `matchType: 'doubles'`, and it is client-writable. Every singles/doubles fork tests `isDoublesMatch()`, which checks the *shape* — two sides of two players each. Treating the label as the discriminator silently drops those two-player matches out of the singles standings.
- **Played-match fields are not in the `matchFields()` create allow-list either** (`undoSnapshot`, `reportSubmission`, `winner`, `completedAt`, `reportUrl`, and the timing fields). Each later transition trusts one of them, so letting a creator pre-plant them let one player settle a match alone. The same reasoning drives the other match rules: an undo must restore and *consume* the server-written snapshot and may only land on `scheduled`/`in_progress`; linking a guest opponent to a completed result reopens it as `pending_report` for the linked player to confirm. `firebase/scripts/rules-auth.test.mjs` covers these; extend it with any new transition.
- **`side1`/`side2` are not in the `matchFields()` allow-list**, so clients cannot write them. They decide standings credit and report authorization, and no rule can tie them to `playerIds`; a client could otherwise name four uninvolved players and have their teams credited. Doubles matches are created by `createDoublesMatch`, which uses the Admin SDK. The creator must be on side 1, mirroring the singles `player1Id == request.auth.uid` rule.

### Web admin page structure

`/admin` scopes everything to one **page-level season** chosen in the header; changing it resets the roster's filter, search, and selection. An account that leads two or more divisions also gets a **Division** picker there. An app developer or admin (`isAdminRole()`) is offered every division, grouped by whether they lead it, play in it, or neither, since the rules' `isAdmin()` lets them read all of them; everyone else is offered the divisions they lead. The Season picker is `seasonOptionsWithData()`: the default window plus every season the division has levels or rostered memberships in. It lives in the `AdminRoute` wrapper, which keys `AdminPage` by the chosen division id, so switching remounts the page and no roster selection, pending write, draft, or scheduler choice can carry into another division; only the season is passed across. The choice is remembered per account in `localStorage` (`admin-division:<uid>`), and a remembered division the account can no longer open falls back to one it leads, then its active division, then the first by name. Three tabs render one panel at a time:

- **Roster** (default) — the players grid (checkbox · Player · Email · Status · Division · remove) plus everything needed to add and assign players: search, filter chips per division level, inline per-row division `<select>` that writes immediately, bulk assign, the inline Add player panel, and the Import roster modal. Clicking a player's name opens the detail panel that carries the historic-match linking, contact update, and undo tooling.
- **Divisions** — the season's division levels as cards, plus the level editor.
- **Tools** — round-robin scheduler, playoffs, reported-message queue, ranking repair, and CSV exports.

Each roster row is one player holding up to two memberships (`RosterRow.memberships`, singles first; `membership` is the singles one when there is one and carries role and status). The Division level cell renders one select per match type the season has levels for, so a season with only singles levels looks as it always did. Pending writes and drafts are keyed by `slotKey(userId, matchType)`, never by user alone, so a doubles change can't overwrite or settle a singles one. Clearing one of two levels removes only that level (`removeTarget.levelId`); clearing the only one is the season removal.

`app/admin/page.tsx` owns all state and handlers; the tabs and dialogs are presentational files beside it (`RosterPanel.tsx`, `DivisionsPanel.tsx` with `LevelFormDialog`, `ToolsPanel.tsx`, `PlayoffsPanel.tsx`, `RosterDialogs.tsx`, `PlayerDetailDialog.tsx`), and constants and helpers live in `adminModel.ts`. The Playoffs tool's state is the one exception in shape, not in place: it is grouped in `usePlayoffAdmin()`, which the page calls, so it still survives a tab switch. Keep new state in the page so a tab switch does not reset it. Web design tokens have one source, `app/shared/tokens.ts`: the root layout writes `rootTokenCss` onto `:root`, so a token changes only there. It also writes `darkPalette` under `prefers-color-scheme: dark`, so the web app follows the device's theme with no toggle; solid fills use `brandFill`/`courtGreenFill`/`destructiveFill` with `onBrand` text, because `clubhouseGreen`, `courtGreen`, and `destructive` are text shades that lighten in dark mode. In live scoring (`matches/[id]/page.tsx`), controls that lock during a write use `aria-disabled` with handler guards, never `disabled`, which drops keyboard focus.

Row-level division changes are optimistic: the pending level is held in local state, shown with a transient "Saved" label, rolled back if the write fails, and dropped once the memberships snapshot reports the same value. Unassigned rows reuse the app's existing amber pair (`unassignedSoft` / `unassignedText`, `#fff3cd` / `#856404` in light with a dark variant, the leader-badge tint) — do not introduce a new state color.

### Round-robin match scheduling

Division leaders/admins generate a full season's fixtures from the Admin tab's "Round-Robin Scheduler" (mobile: `apps/mobile/app/round-robin-scheduler.tsx`; web: the "Round-Robin Scheduler" card on the `/admin` Tools tab): pick a season + division level, select players (defaults to that season/level's active `DivisionMembership` roster), configure single/double round robin, round interval, start date, and optional ranking-based seeding, then "Generate preview" (client-side, via `previewRoundRobinSchedule()`) before "Publish schedule" (server-side, via `publishRoundRobinSchedule()`) actually creates the matches. Preview and publish share the same `generateRoundRobinSchedule()` algorithm from `@tennis/shared`, so the preview is guaranteed to match what gets created.

### Account deletion

Users delete their own account from Profile (web `/profile`, mobile Profile tab). The client re-authenticates with the user's password (`reauthenticateWithCredential`) as a UX safeguard, then calls the `deleteAccount` callable, which does the actual PII scrub + Firebase Auth deletion server-side (see `firebase/src/users/deleteAccount.ts` above). Division leaders must hand leadership on before they can delete their account: they make another player a leader and step down from the Admin roster (`setDivisionLeader`). On web, after the callable succeeds the client also signs out of Firebase Auth and posts to `/api/auth/logout` to clear the session cookie before redirecting to `/login`.

### Message reporting & blocking

Any channel participant can report a message (reason: `harassment | spam | inappropriate | other`, optional note) via `reportMessage()`, which writes a `messageReports/{reportId}` doc scoped to the reporter's `divisionId`. Division leaders/admins see pending reports for their division via `useDivisionMessageReports()` (mobile: Admin tab; web: the "Reported messages" card on the `/admin` Tools tab) and resolve them with `resolveMessageReport()`, either dismissing the report or removing the offending message. Resolution goes through the `resolveMessageReport` callable, since a reported direct message lives in a channel the leader is not part of. Independently, any user can block another user's messages via `blockUser()`/`unblockUser()`, which write to the caller's own `users/{uid}.blockedUserIds` — this is a client-side filter (blocked senders' messages are hidden from the message list and excluded from DM search results on both web and mobile) rather than a server-enforced send restriction. `onNewMessage` does honor it for push notifications, so a blocked sender's text never reaches the blocker's lock screen. Both apps' Profile screens list currently-blocked users with an unblock action.

### Wearable support

**`apps/mobile/modules/wear-os/index.ts`** — the TypeScript surface, a thin wrapper over `NativeModules.WearOs`:

- `sendScoreToWear(score: LiveScore, payload: Omit<WearScorePayload, 'score'>): Promise<void>` — `payload.matchId` is **required**; the native side rejects a snapshot without one, since match id is what scopes commands to the match the watch is actually showing. `payload.canScore` is true only for a participant while the match is `in_progress`; the phone forwards it in the v1 envelope so a spectator's watch is read-only. This call never rejects: watch sync is peripheral and the match screen awaits it inside the scoring flow, so a transport failure is logged rather than thrown.
- `isWearOsAvailable(): Promise<boolean>` — whether *a* watch is connected. It cannot tell whether that watch has this app.
- `isWatchAppInstalled(): Promise<boolean>` — whether a reachable watch actually has this app, via `CapabilityClient`. **This is the gate for any "open on watch" control**, never `isWearOsAvailable()`, which is true for a paired watch that has never had the app and so offers a control that does nothing.
- `launchWatchApp(): Promise<boolean>` — opens the app on every reachable watch that has it, resolving whether one accepted. Never rejects, like the rest of the module.
- `addWearScoreInputListener(handler)` / `addWearSyncRequestListener(handler)` — the sync listener must answer with a snapshot, or a watch that just woke shows a stale score until the match document next changes.

The Android implementation is **not** an Expo module. It is a React Native bridge module, `app/src/main/java/com/companytennisleague/app/wear/WearOsModule.kt`, registered through `WearOsPackage` in `MainApplication`. The Kotlin file still sitting under `apps/mobile/modules/wear-os/android/` is a pre-v1 Expo module that nothing autolinks (neither local module directory has an `expo-module.config.json`) — it is dead code kept only as a reference and must not be edited as if it were live.

**`apps/mobile/modules/apple-watch/`** — the Apple Watch surface (`sendScoreToWatch`, `isAppleWatchConnected`, `addWatchScoreInputListener`, `addWatchConnectedListener`). Nothing in the app imports it yet, and it has none of the match-id scoping the Wear path has.

**Native iOS ↔ watchOS protocol.** The native iOS client (`apps/mobile/ios`) and `TennisScoringWatch` share one message format, `WatchMessages.swift` in `TennisCore`. Every value is a string, so each message is a valid property list. `score` is the `LiveScore` JSON (the same key the React Native module sends, which the watch shows read-only), and commands are `{ action: "point", player, matchId }` or `{ action: "undo", matchId }`. The phone discards any command whose `matchId` is not the match on screen, and a command without one fails to parse. It answers every command with `{ applied: "true" | "false" }` (no match screen open counts as false), and the watch confirms a tap only on `"true"`. Snapshots also carry `canUndo`, `isParticipant`, and `sentAt` (Unix milliseconds); the phone sends one for every status, and `{ removedMatchId }` for a deleted match. A snapshot more than five minutes old is shown but is not live. `MatchWorkoutSession` records and saves a tennis workout (`HKLiveWorkoutBuilder`) while a scoreable match is live, discards one under a minute, and requests Health access when the player first sees a scheduled match; the watch target needs both `NSHealthUpdateUsageDescription` and `NSHealthShareUsageDescription`. Starting it still ends a workout running in Apple's Workout app, since watchOS allows one session at a time. Unlike the Wear pair, the iOS and watchOS apps ship in one bundle and update together, so there is no pre-v1 path to carry.

Changes to the `LiveScore` type shape **must** be reflected in both native modules and in `TennisCore`'s `ScoringModels.swift`.

**Wear protocol (v1).** `WearSyncProtocol.kt` holds the contract; the watch mirrors the same constants in `wear/src/main/java/com/tennisleague/watch/MainActivity.kt`. The phone is authoritative and wraps each score in an envelope carrying `protocolVersion`, `sessionId`, `matchId`, a monotonic `sequence`, and recently acknowledged event ids; the watch replies with commands carrying the same session, match, sequence, and a unique event id, which `WearCommandValidator` checks for version, session, match, ordering, and duplicates.

Two things are load-bearing:

- **`sessionId` identifies one phone process.** The sequence counter lives in memory and restarts at 1 when the process does. Without the session check, a watch that kept counting across a phone restart rejects every snapshot the new process sends as stale, and the phone in turn rejects the watch's commands. The watch resets its ordering state whenever the session id changes.
- **Remote launch is a two-artifact contract with no compiler behind it.** The phone's `launchWatchApp` sends an `ACTION_VIEW` intent through `RemoteActivityHelper` (`androidx.wear:wear-remote-interactions`); `:wear`'s `MainActivity` answers it with a second intent filter (`VIEW` + `DEFAULT` + `BROWSABLE`, scheme `tennisleague`) and `launchMode="singleTask"`, and `wear/src/main/res/values/wear.xml` advertises the capability the phone queries. `WATCH_APP_CAPABILITY` and `LAUNCH_URI` in `WearSyncProtocol.kt` are the phone's copy of both strings and nothing checks them across the module boundary: a capability mismatch makes the phone report that no watch has the app, and a scheme mismatch makes the intent resolve to nothing, so the launch reports success and does nothing.
- **`RemoteActivityHelper` is the only way to do this.** It accepts nothing but `ACTION_VIEW` with a data URI and `CATEGORY_BROWSABLE` — `checkTargetIntentPrecondition()` throws otherwise — which is why the watch filter must match that exact shape. Reusing the Data Layer instead (a message plus a `WearableListenerService` calling `startActivity`) does not work: a watch whose app is not already running has no visible window, so that is a background activity start, and receiving a Data Layer message is not one of the platform's exemptions.
- **Liveness is phone-decided.** Each v1 snapshot carries `canScore`, from `isScoreable(status, canScore)` in `WearSyncProtocol.kt`: the match is `in_progress` and the match screen hasn't sent `canScore: false`. `WearCommandValidator` rejects commands, v1 and pre-v1, while the last snapshot wasn't scoreable. The watch renders read-only and doesn't hold the screen unless it's true, and applies the same rule itself when an older phone omits the field; keep the copy in `MainActivity.kt` in step.
- **Ambient.** `:wear` depends on `androidx.wear:wear`, and `MainActivity` is a `ComponentActivity` with an `AmbientLifecycleObserver`. `FLAG_KEEP_SCREEN_ON` is held only for `SCREEN_HOLD_MS` after a scoreable snapshot; a screen that isn't scoreable, or not updated for `AMBIENT_STALE_MS`, goes back to the watch face. Watch copy and colors live in `wear/src/main/res/values/strings.xml` and `colors.xml`.
- **Both sides carry the pre-v1 paths for one rollout.** `:app` and `:wear` install as separate artifacts and update independently, so switching paths in one release would leave a mixed pair silently unable to talk. The phone mirrors every snapshot onto `/tennis/score` and accepts bare-string commands on `/tennis/point`; the watch uses those paths only until it has seen a v1 snapshot, so a v1 pair never sends a command twice. Delete both sides together once a v1 build of each artifact has shipped.

## Key Conventions

### TypeScript

- TypeScript 6.0 strict mode across all packages (`strict: true`, `ignoreDeprecations: "6.0"`).
- `moduleResolution: bundler`, `module: ESNext`, `target: ES2020`.
- Shared types live in `packages/shared/src/types/` — import from `@tennis/shared`, never duplicate.
- `firebase-client` exports are the only sanctioned way to read/write Firestore from apps.

### Lint

The root `eslint.config.mjs` is the only ESLint config: ESLint 10 reads flat config alone, so the `.eslintrc.json` files that used to sit at the root and in `apps/web` were ignored and have been removed. It enables `react-hooks/rules-of-hooks` (error) and `react-hooks/exhaustive-deps` (warning) for `apps/web`, `apps/mobile`, and `packages/firebase-client`, and the `@next/next` recommended and Core Web Vitals rules for `apps/web`. Only those two hook rules are on: the React Compiler rules in `eslint-plugin-react-hooks` 7's `recommended` preset assume code written for the compiler. A dependency list that leaves something out on purpose carries a comment saying why above an `eslint-disable-next-line react-hooks/exhaustive-deps`. The web lint covers `app/`, `lib/`, and `middleware.ts`; the mobile lint covers `app/`, `components/`, `hooks/`, `theme/`, `store/`, and `modules/`. A new top-level source folder in either app needs adding to its `lint` script.

### Build tooling

Both `packages/shared` and `packages/firebase-client` use custom `scripts/tsup-build.mjs` wrappers that resolve the `tsup` CLI from either the package's own `node_modules` or the workspace root. Similarly, `apps/web` uses `scripts/next-build.mjs` to locate the Next.js CLI robustly across hoisted/non-hoisted Vercel install layouts. Do not replace these with bare `tsup` or `next build` calls in `package.json` scripts.

### Environment variables

```text
# Web (NEXT_PUBLIC_*) / Mobile (EXPO_PUBLIC_*) — same Firebase project
NEXT_PUBLIC_FIREBASE_API_KEY / EXPO_PUBLIC_FIREBASE_API_KEY
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN / EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN
NEXT_PUBLIC_FIREBASE_PROJECT_ID / EXPO_PUBLIC_FIREBASE_PROJECT_ID
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET / EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID / EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID
NEXT_PUBLIC_FIREBASE_APP_ID / EXPO_PUBLIC_FIREBASE_APP_ID
NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID / EXPO_PUBLIC_FIREBASE_MEASUREMENT_ID

# Web push (Web Push certificate key)
NEXT_PUBLIC_FIREBASE_VAPID_KEY

# Web session cookie (signs tennis-auth; the middleware has no fallback)
NEXTAUTH_SECRET

# Web server-side Admin SDK (middleware and the add-division-member route); also read by the backfill scripts
FIREBASE_ADMIN_PROJECT_ID, FIREBASE_ADMIN_CLIENT_EMAIL, FIREBASE_ADMIN_PRIVATE_KEY

# Public site origin for robots.txt / sitemap.xml / page metadata (build-time inlined)
NEXT_PUBLIC_SITE_URL

# Cloud Functions only (firebase/.env.<PROJECT_ID>, written by the deploy workflow)
APP_BASE_URL                 # required in production: https:// origin for invite and match links
ALLOWED_EMAIL_DOMAIN         # onUserCreated sign-up domain; blank rejects every sign-up
GITHUB_OWNER, GITHUB_REPO, GITHUB_API_URL, GITHUB_FEEDBACK_LABELS   # GITHUB_REPO must be private: submitFeedback refuses a public one.
                             # The deploy workflow writes GITHUB_OWNER/GITHUB_REPO from the FEEDBACK_REPO variable or secret
                             # (`repo` or `owner/repo`), since GitHub refuses names that start with GITHUB_

# Firebase Functions secret storage only
GITHUB_TOKEN
```

GitHub credentials must never use `NEXT_PUBLIC_*` or `EXPO_PUBLIC_*`; web and mobile feedback code calls Firebase Functions only, and `firebase/src/feedback/submitFeedback.ts` is the single GitHub API integration point.

See `SETUP.md`, `.env.example`, and `apps/mobile/.env.example` for the full setup list. Note that Version 1.0.0 uses Firebase email/password auth; legacy PingID/OIDC placeholders in older local env files should not be treated as active app requirements unless that auth flow is intentionally reintroduced.

### Testing

- Tests live in `packages/shared/src/**/__tests__/` following `*.test.ts` naming.
- Test files cover the score engine, ranking engine, round-robin scheduler, profile utilities, division/season helpers, and match status metadata.
- `@tennis/shared` holds the JavaScript tests. CI runs `pnpm --filter @tennis/shared test` on pushes to `Main`/`main` and pull requests targeting `Main`, `main`, or `claude/**`, and only when the `shared_or_root` path filter matches.
- `fixtures/mobile-contract/engine-parity.json` records what the TypeScript score engine, ranking engine, match-side helpers, doubles ids, and tip priority return for deterministic inputs (six full matches played point by point, among others). `mobileContractFixture.test.ts` replays it against TypeScript and `ParityFixtureTests.swift` against Swift. **After any intentional engine change, run `pnpm fixtures:mobile-contract` and port the change to Swift**: the Jest replay fails until the fixture is regenerated, and the Swift replay fails until the port matches. Never hand-edit the fixture.
- The Swift package `apps/mobile/ios/TennisKit` carries XCTest suites for `TennisCore` (the engine ports, tolerant Firestore decoding, the watch messages) and `TennisAppModel` (the view models, driven by the in-memory `DemoBackend`). `native-mobile.yml` runs them on macOS, the Foundation the app ships on (string comparison differs from Linux's). `pnpm ios:test` runs them locally.
- The Android module carries Kotlin unit tests (`apps/mobile/android/app/src/test/`) for the score engine, ranking engine, and Wear protocol. `ci.yml`'s `mobile_native` job runs them (`:app:testReleaseUnitTest`); `pnpm android:test` runs them locally, after `pnpm install`.
- `firebase/scripts/functions.test.mjs` calls the built bundle's handlers through each function's `run()` with the Admin SDK pointed at the emulators: ranking recalculation (including two confirmations racing), report PDF generation, `recordMatchOnBehalf`, and the roster callables (`upsertDivisionMembership`, `removeDivisionMembership`, `addPlayerToDivisionByEmail`), including the waitlisted-membership, detach-on-removal, and never-move-a-registered-account behavior described under `divisionFunctions.ts`. It also covers match reminders (once per start time, again after a postponement) and playoff brackets (seeding, byes, advancement through to a champion, ignoring a repeated or foreign trigger, and cancellation). Because `firebase-admin` is external to the bundle, a test can patch `Query.prototype.get` or `Messaging.prototype.sendEachForMulticast` to hold a read or fail a send.
- `firebase/scripts/callables.test.mjs` drives `scoreMatchPoint` (a retried `pointId` answers with the current score rather than scoring twice, including the point that ended the match; either doubles partner may score; non-participants and finished matches are refused), `deleteAccount` (the PII scrub, leaving every division roster and group chat while keeping direct conversations, archiving rostered memberships, and refusing a division leader; `Auth.prototype.deleteUser` is stubbed because no Auth emulator runs), and `acceptInvite` (joining the invite's division, handing a placeholder's matches and memberships to the new account, email matching, expiry, single use, and the rate limit). `test:functions` runs it after `functions.test.mjs` with `--test-concurrency=1`, since both files clear the same emulator.
- Tests that reproduce a known, unfixed bug (in `rules-auth.test.mjs` and `functions.test.mjs`) are marked with `knownBug(...)`, which sets node:test's `todo`: they run and report, but do not fail CI. When the fix lands, remove the marker so a regression fails again.
- Test runner: Jest 30 + ts-jest 29. Build tool: tsup 8.
- Add tests when modifying scoring or ranking logic — the score engine is extensively tested.

### CI

Defined in `.github/workflows/ci.yml`. Triggers: push to `Main`/`main`, and pull request to `Main`/`main`/`claude/**`. Pushes to `claude/**` deliberately do not trigger it: they did once, and every pull request from such a branch ran the workflow twice. **`Main` is the default branch and the filters are case-sensitive**: while every workflow named only `main`, no CI ran on any pull request for a week and the failure was invisible, because a workflow whose branch filter matches nothing produces no runs rather than a failure. `main` is kept alongside `Main` in every workflow so a rename does not repeat that. Node 22, pnpm 9.15.5. A `changes` job path-filters which downstream jobs run. **Every filter also includes `.github/workflows/ci.yml` itself** — otherwise a PR editing only `ci.yml` would land a change to a filtered job with that very job skipped. Keep that entry in any new filter you add.

- `lint_typecheck` (always runs): a check that no npm, Yarn, or Bun lockfile is committed (EAS picks the package manager from the root lockfiles and checks npm's before pnpm's, so a stray `package-lock.json` made every EAS build install with `npm ci` and fail at "Read app config") → install (`--frozen-lockfile`) → typecheck → lint → **build**. This is the unconditional gate. The build step runs last (it is the most expensive) and exists because only a real bundler catches a bad module path that `typecheck` waves through behind an `as any`.
- `shared_tests` (filter `shared_or_root`: `packages/shared/**`, root `package.json`/`pnpm-lock.yaml`/`pnpm-workspace.yaml`/`tsconfig.base.json`): `pnpm --filter @tennis/shared test`.
- `firebase_rules_tests` (filter `firebase`: `firebase/**`, `packages/shared/**`, root `package.json`/`pnpm-lock.yaml`/`pnpm-workspace.yaml`, or `osv-scanner.toml`, so a dependency-only change still runs the audit): sets up Temurin JDK 21 (firebase-tools 15 refuses to start the emulators on anything older), then `pnpm check:firebase-rules` → `pnpm --filter @tennis/firebase-functions test:rules` (the signed-out smoke test, then `scripts/rules-auth.test.mjs`, which exercises signed-in match transitions with `@firebase/rules-unit-testing`) → `pnpm --filter @tennis/firebase-functions test:functions` → `pnpm audit --audit-level=high`. The rules checks deliberately run **before** the audit, so a failing audit can never suppress the rules signal. The audit step is `continue-on-error` only so the `google/osv-scanner-action` fallback step casts the deciding vote; the pair together is still blocking. Suppressed advisories with justifications live in `osv-scanner.toml`.
- `mobile_bundle` (filter `mobile`: `apps/mobile/**`, `packages/**`, root manifests): builds the workspace deps, runs `pnpm check:mobile-codegen`, bundles for release with `expo export:embed`, then compiles that bundle with the exact pinned `hermesc` the Android Gradle build uses. Nothing else exercises Metro or Hermes, and each stage catches a distinct class of EAS-only failure.
- `mobile_native` (same `mobile` filter): the only job that compiles C++. Sets up JDK 17 and NDK `27.1.12297006` (pinned by react-native 0.86.2's version catalog), then runs `./gradlew :app:assembleRelease` for `arm64-v8a` only — the failures it catches (C++ API and codegen mismatches) are architecture-independent, and the APK is unsigned because the job exists to prove the code compiles, not to ship anything. Before the app assemble it runs `:app:testReleaseUnitTest`, the Kotlin unit tests, which reuse the release Kotlin compile. It also runs `./gradlew :wear:assembleRelease` first: `:wear` is the one Gradle module nothing else in CI builds, so a broken watch manifest or resource used to surface only in an EAS `wear-preview` build. That step sits after the NDK install because that is what accepts the SDK licenses, and before the app assemble because it is far cheaper and fails fast.

The mobile jobs use deliberate `ci-placeholder` values for the `EXPO_PUBLIC_FIREBASE_*` vars, not secrets: `app.config.js` hard-fails when `CI=true` and they are unset, and real secrets would make both jobs unusable on fork and Dependabot pull requests. Do not replace them with repository secrets.

**Code scanning runs through GitHub's default setup**, configured in the repository's settings rather than from a workflow file, and it analyzes JavaScript/TypeScript, Python, and Actions. There is deliberately no `codeql.yml`: an advanced CodeQL workflow cannot upload results while default setup is enabled (`CodeQL analyses from advanced configurations cannot be processed when the default setup is enabled`), so the one this repository used to carry failed every single run. To move to an advanced configuration — for custom queries or a `codeql-config.yml` — turn default setup off in **Settings → Code security** first, then add the workflow; running both is what breaks.

`.github/workflows/debug-apk.yml` — manual (`workflow_dispatch`) build of an installable Android APK for field debugging. `mobile_native` compiles the `ci-placeholder` Firebase values into its bundle, so its APK cannot sign in; this workflow assembles the same `arm64-v8a` release APK with the real config from the `NEXT_PUBLIC_FIREBASE_*` repository secrets, signed with the debug keystore, fails if the bundle still contains `ci-placeholder`, and uploads the APK as an artifact kept for 14 days. It also builds the `:wear` watch APK with the same debug keystore and uploads it as a second artifact, the one way to get an installable watch build when the Expo account's monthly EAS quota is spent; the phone and watch exchange scores only when both come from the same run, since the Data Layer requires a shared signing key. A debug-signed APK cannot upgrade a Play-signed or EAS-signed install, so uninstall that first. It is dispatch-only so secrets never reach a pull request.

`.github/workflows/uptime.yml` requests the live web app's `/api/health` and `/api/readiness` every hour (origin from the `UPTIME_BASE_URL` repository variable, else `APP_BASE_URL`) and fails when either doesn't answer 200; a failed scheduled run emails whoever last changed its `cron` line, which is the only alert. It reads no Firestore and calls no function. `docs/operations.md` is the runbook for it, Firestore backups, the `staging` environment's approvals, error alerts, and rollback.

`.github/workflows/native-mobile.yml` is the macOS-only part of CI: the `TennisKit` Swift tests and `scripts/ios-typecheck.sh`, on pull requests and `Main` pushes touching `apps/mobile/ios/**` or the parity fixture.

There is no separate Firebase rules guard workflow. `pnpm check:firebase-rules` in `firebase_rules_tests` scans the whole rules files for the same open-access patterns and more, so the old diff-only `firebase-safety-guard.yml`, which also re-ran the same emulator smoke test, was removed as a duplicate.

`.github/workflows/eas-build.yml` — Android builds via EAS. EAS profiles pre-build `@tennis/shared` and `@tennis/firebase-client`. Firebase env vars come from GitHub secrets. **A published GitHub release (not a prerelease) builds `production` and `wear-production` as a matrix and submits both to Play's production tracks** through the `play-production` and `wear-play-production` submit profiles (`--auto-submit-with-profile`, `releaseStatus: "completed"`). The release's commit must be on the default branch and its tag must be `v` + `expo.version` from `apps/mobile/app.json`; the profile step checks both before any EAS build starts. **Every other build is a manual `workflow_dispatch`**, with a `target` of `mobile`, `production`, `wear`, or `wear-production` → `preview`, `production`, `wear-preview`, or `wear-production`. `production` does not set `buildType: apk` the way `preview` does. **It is the only release-signed way to build the watch APK** (`debug-apk.yml` builds a debug-signed one), so testing anything that needs both artifacts on real hardware means dispatching `wear` by hand alongside whatever built the phone.

- **`production` and `wear-production` run only from the default branch** (read from `github.event.repository.default_branch`). The profile step fails on any other ref, so a release build cannot come from an unmerged branch.
- **There is no push trigger.** Every merge to `Main` touching the app used to start an unattended production build, which spent the Expo account's monthly Android build quota with no release decision behind it. Dispatch `production` to cut a release.
- **A running build is never cancelled** (job-level `concurrency` per matrix target, `cancel-in-progress: false`), so two dispatches cannot race the `versionCode` stamp. GitHub keeps at most one pending run per group, so a third dispatch of the same target replaces the pending second.

**EAS signs only `:app` on its own.** It writes `eas-build-inject-android-credentials.gradle` into `android/app` and applies it from `app/build.gradle`, so `:wear` reads the same `$EAS_BUILD_WORKINGDIR/credentials.json` in its own `build.gradle` and signs with it. Without that, `wear-production` bundles came out unsigned and Play refused them.

**Play submission from a dispatch is opt-in.** The `submit` input adds `--auto-submit`, which uses the `submit` profile in `eas.json` named after the build profile: `production` goes to the `internal` track and `wear-production` to `wear:internal`, both with `releaseStatus: "draft"` (Play refuses any other status while the app is a draft). The Google service account key is stored in EAS credentials, not in the repository or GitHub secrets. Preview targets have no submit profile, and the workflow refuses `submit` for them before building.

**There is no pull request trigger either.** Every pull request touching the app used to start a roughly 70-minute EAS `preview` build, which used up the Expo account's monthly Android build quota and failed every app pull request once it ran out. `mobile_bundle` and `mobile_native` in `ci.yml` compile what an EAS build would reject; dispatch the workflow by hand to get an installable preview. The APK or AAB lands in the Expo dashboard, never as a GitHub artifact.

**Release `versionCode` comes from the workflow's run number.** For the `production` and `wear-production` profiles, a step runs `scripts/stamp-android-version-code.mjs`, which sets `expo.android.versionCode` in the runner's `app.json` to `VERSION_CODE_OFFSET + github.run_number` before `eas build` uploads the project (`:wear` ships `1000000 +` that value). The Android profiles no longer use `autoIncrement`: it bumped the runner's copy of `app.json`, which nothing committed back, so every production build reused one `versionCode` and Google Play rejects a repeat upload. Three things follow:

- `VERSION_CODE_OFFSET` in `eas-build.yml` only ever goes up. Raise it if the workflow is renamed or recreated (its run number restarts at 1) or after uploading a higher `versionCode` by hand. The script fails rather than produce a code Play has already seen.
- A production build started outside this workflow (`pnpm --filter @tennis/mobile build:android` uses the default `production` profile) takes `versionCode` straight from `app.json`. Release from the workflow.
- `"appVersionSource"` stays `"local"`. `"remote"` is not a drop-in fix here: `android/build.gradle` reads `versionCode` from `app.json` into `rootProject.ext.appVersionCode`, so EAS can neither seed a remote counter from the module `build.gradle` (it tried to store the variable name and the build failed) nor write a remote value into the build. iOS keeps `autoIncrement: "buildNumber"`; no workflow builds iOS, so a local build's bump can be committed.

`.github/workflows/deploy-firebase-function.yml` — targeted Firebase Functions deploy workflow for selected Functions. It runs on manual dispatch and on pushes to `Main`/`main` that touch `firebase/**`, `packages/shared/**`, or the workflow itself. It builds the targeted bundle, validates GitHub feedback configuration and `GITHUB_TOKEN` access, writes Firebase params, and deploys selected Functions.

Six things to know before relying on it:

- **Deploys share one concurrency group across all refs and are never cancelled mid-run** (`cancel-in-progress: false`). Every run targets the same project, so a branch dispatch waits for a `Main` deploy instead of interleaving with it, and cancelling a `firebase deploy` part-way can leave some functions on the new commit and others on the old one.
- **It deploys to the `staging` GitHub environment only.** There is no production job. It previously carried a `deploy_production` job whose only step echoed a message, so a run that "succeeded" had deployed nothing to production.
- **Firestore and Storage rules are not deployed by it.** They go out through `deploy-firebase-rules.yml`, described next.
- **A function must be named in two places or a push deploy silently skips it**: exported from `firebase/src/targetedDeployIndex.ts` (which `build:targeted-deploy` bundles to `lib/index.js`), and listed in the workflow's `TARGETED` string. The "Choose and verify the functions to deploy" step only checks the names it is given, so a function missing from that list passes CI and then fails at the call site with `functions/not-found`.
- **A dispatch with `scope: full` deploys every function `firebase/src/fullDeployIndex.ts` exports**, which adds `generateMatchReport`, `health`, and `readiness`. It builds with `build:full-deploy` (every build script writes `lib/index.js`). `index.ts` is `fullDeployIndex.ts` plus `onUserCreated`, so a new function goes in `fullDeployIndex.ts`. `onUserCreated` is left out of the bundle, not just the `--only` list, because `firebase deploy` resolves the params of every function in the bundle and stops on its unset `ALLOWED_EMAIL_DOMAIN` even when the function isn't selected. It is deployed only when `include_on_user_created` is ticked (which builds `index.ts` with `build`), and that refuses to run without an `ALLOWED_EMAIL_DOMAIN` repository variable: the blocking function's deploy fails on a project without Identity Platform, and with Identity Platform on, a blank domain rejects every sign-up.
- **The feedback-token check gates every deploy.** The workflow reads `GITHUB_TOKEN` from Secret Manager and requires exactly HTTP 422 from the GitHub issues endpoint. A missing or expired token fails the whole run, including deploys of functions unrelated to feedback.
- **`APP_BASE_URL` is required.** The params step writes it to `.env.<PROJECT_ID>` from the `APP_BASE_URL` repository variable and fails the run when it is unset or not `https://`. Invite links (`sendInvite`) and match emails (`recordMatchOnBehalf`) are built from it, and in production both throw `failed-precondition` without it; the old localhost fallback either threw after saving the match or sent players localhost links.

`.github/workflows/deploy-firebase-rules.yml` — manual (`workflow_dispatch`) deploy of Firestore rules, Storage rules, or Firestore indexes from one chosen commit, to the same `staging` environment and secrets as the functions workflow. It exists because a hand-run `firebase deploy --only firestore,storage` from `Main` once put the email-verification rules live before the clients that handle them shipped, and the rules had to be rolled back by hand.

- **Ordering is the operator's call, and the header of the workflow spells it out.** Rules that only allow something new go out before the clients that need it; rules that restrict something go out after the web and mobile clients are live in the stores. A release that does both is two runs from two commits. Deploy mode refuses to start unless `clients_released` is ticked.
- **`ref` must be on the default branch.** The `verify` job checks that, then runs `pnpm check:firebase-rules` and the emulator rules suite at that exact commit, with no secrets.
- **`dry-run` is the default.** It runs `firebase deploy --dry-run` and writes a diff of the commit's rules against the live ruleset (read through the Firebase Rules API) to the run summary. A deploy writes the same diff, so the summary records what it replaced.
- **Rollback is another run** in deploy mode with `ref` set to the last known-good commit.
- The service account in `FIREBASE_SERVICE_ACCOUNT_JSON` needs permission to read and release rulesets (Firebase Rules Admin), and Cloud Datastore Index Admin for the indexes target. It is never cancelled mid-run (`cancel-in-progress: false`), so Firestore and Storage cannot be left on rules from different commits by a second dispatch.

### Dependency constraints

`.github/dependabot.yml` and the root `pnpm.overrides` encode constraints that were each learned from a broken build. Read the comments there before bumping anything in this set:

- **`react-native` is pinned by the Expo SDK.** Dependabot ignores its minor/patch bumps; it must be moved *with* every Expo SDK upgrade to the version in `expo/bundledNativeModules.json`. Leaving it behind on 0.83.1 under SDK 57 (which wants 0.86.2) broke the Android native build.
- **TypeScript majors are manual.** TypeScript 7 is the native (tsgo) port and drops the JS compiler API that `tsup --dts`, `ts-jest`, and typescript-eslint all need.
- **`react-native-reanimated` minors/majors are ignored**, because its version is dictated by the `react-native-worklets` peer range `expo-modules-core` accepts, not by what reanimated publishes.
- **The Babel toolchain stays on 7.** `babel-preset-expo` asserts `^7.0.0-0`, so `@babel/core` 8 fails the Metro transform outright. The `^7.29.6` override pins it; a major bump defeats the override rather than being blocked by it. Overrides do not reach auto-installed peers, so `apps/web`, `packages/firebase-client`, and `firebase` also list `@babel/core` as a dev dependency: without it pnpm resolved the optional peer of `next`'s `styled-jsx` and of `react-native` to 8.
- Expo-constrained packages are grouped separately (`expo-toolchain`) from everything else (`monorepo-npm`) so one blocked native package cannot hold back unrelated updates.
- **Web React is overridden to 18.2.0.** `apps/web/package.json` declares `react`/`react-dom` 19.2.8, but the root `@tennis/web>react` / `@tennis/web>react-dom` overrides force 18.2.0, which is what actually installs. Change the override, not just the app manifest, or the two will keep disagreeing.
- `pnpm.neverBuiltDependencies` skips install scripts for `react-native-screens`, `react-native-reanimated`, and `react-native-gesture-handler`.
