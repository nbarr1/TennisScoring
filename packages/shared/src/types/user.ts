export type UserRole = 'player' | 'division_leader' | 'admin' | 'app_developer';

export const PRIVILEGED_ROLES: readonly UserRole[] = [
  'admin',
  'division_leader',
  'app_developer',
];

export function isPrivilegedRole(role: unknown): role is UserRole {
  return typeof role === 'string' && (PRIVILEGED_ROLES as readonly string[]).includes(role);
}

/**
 * Whether a role has app-wide admin rights. Mirrors `isAdmin()` in
 * firestore.rules, which grants both admins and app developers; server checks
 * that tested `role === 'admin'` alone locked app developers out of actions
 * the rules let them take directly.
 */
export function isAdminRole(role: unknown): boolean {
  return role === 'admin' || role === 'app_developer';
}

export interface ContactPreferences {
  allowEmail: boolean;
  allowSMS: boolean;
  allowInApp: boolean;
}

export type DayOfWeek = 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat';

export interface AvailabilitySlot {
  day: DayOfWeek;
  from: string; // "HH:MM" 24-hour
  to: string;   // "HH:MM" 24-hour
}

export interface Availability {
  slots: AvailabilitySlot[];
  note?: string;
}

export const DAYS_OF_WEEK: DayOfWeek[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export const DAY_LABELS: Record<DayOfWeek, string> = {
  sun: 'Sun', mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat',
};

export interface User {
  id: string;
  displayName: string;
  email: string;
  phone?: string;
  avatarUrl?: string;
  contactPreferences: ContactPreferences;
  availability?: Availability;
  divisionId?: string;
  role: UserRole;
  fcmTokens: string[];
  tipsEnabled: boolean;
  tutorialDone?: boolean;
  isRegistered?: boolean;
  inviteStatus?: 'none' | 'invite_sent' | 'registered';
  invitedAt?: number;
  invitedBy?: string;
  rankingSummary?: UserRankingSummary;
  blockedUserIds?: string[];
  accountDeleted?: boolean;
  deletedAt?: number;
  createdAt: number; // Unix ms timestamp
  updatedAt: number;
}

export interface UserRankingSummary {
  divisionId: string;
  /** The season and level of the standings row this summary was taken from. */
  seasonId?: string;
  divisionLevelId?: string;
  rank: number;
  matchesPlayed: number;
  matchesWon: number;
  matchesLost: number;
  setsWon: number;
  setsLost: number;
  gamesWon: number;
  gamesLost: number;
  gameDifferential: number;
  updatedAt: number;
}

/**
 * Publicly accessible profile data that can be shared with division members.
 * Does NOT contain PII like email, phone, or FCM tokens.
 */
export interface PublicProfile {
  id: string;
  displayName: string;
  avatarUrl?: string;
  divisionId?: string;
  role: UserRole;
  tutorialDone?: boolean;
  rankingSummary?: UserRankingSummary;
  /**
   * The email and phone the player lets their division see, mirrored from `users/{uid}`
   * by the `syncProfileContact` trigger: the email only while `contactPreferences.allowEmail`
   * is true, the phone only while `allowSMS` is true. Never written by clients.
   */
  contactEmail?: string;
  contactPhone?: string;
  /**
   * Every division whose roster (`playerIds` or `leaderIds`) holds this account, kept
   * by the `syncProfileDivisions` trigger. The rules let players who share any of these
   * divisions read the profile, so a player whose active division is another one still
   * shows up for opponents and in direct-message search. Never written by clients.
   */
  divisionIds?: string[];
  updatedAt: number;
}

/** @deprecated Use PublicProfile or User (Private) depending on context */
export interface UserProfile {
  id: string;
  displayName: string;
  email: string;
  phone?: string;
  avatarUrl?: string;
  contactPreferences: ContactPreferences;
  availability?: Availability;
}

/**
 * The uid prefix of the demo league's accounts (`pnpm demo:seed`). Firebase Auth never
 * generates a uid with a hyphen, so only an account created with a chosen uid carries it.
 * The functions also honor a `demo: true` token claim; screens use the uid, which they
 * have without reading the token.
 */
export const DEMO_ACCOUNT_UID_PREFIX = 'demo-';

/** True for a demo league account, which can't create divisions or join real ones. */
export function isDemoAccountId(uid: string | null | undefined): boolean {
  return typeof uid === 'string' && uid.startsWith(DEMO_ACCOUNT_UID_PREFIX);
}
