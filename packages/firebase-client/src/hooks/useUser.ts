import { useState, useEffect } from 'react';
import { signOut, type User as FirebaseUser } from 'firebase/auth';
import {
  arrayRemove,
  arrayUnion,
  deleteField,
  getDocFromServer,
  onSnapshot,
  runTransaction,
  setDoc,
  updateDoc,
  writeBatch,
  type FirestoreError,
} from 'firebase/firestore';
import { auth, db } from '../config';
import { userDoc, profileDoc } from '../collections';
import type { User, PublicProfile } from '@tennis/shared';

export { useAuthUser } from './useAuthUser';

type PrivateUserState = {
  user: User | null;
  loading: boolean;
  error: FirestoreError | null;
};

type PublicProfileState = {
  profile: PublicProfile | null;
  loading: boolean;
  error: FirestoreError | null;
};

/**
 * Hook for the authenticated user's private data (PII).
 * Only accessible by the owner.
 */
export function usePrivateUser(uid: string | null, reloadKey = 0): PrivateUserState {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<FirestoreError | null>(null);

  useEffect(() => {
    if (!uid) {
      setUser(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    const unsub = onSnapshot(
      userDoc(uid),
      (snap) => {
        setUser(snap.exists() ? { ...(snap.data() as User), id: snap.id } : null);
        setError(null);
        setLoading(false);
      },
      (snapshotError) => {
        setUser(null);
        setError(snapshotError);
        setLoading(false);
      },
    );
    return unsub;
  }, [uid, reloadKey]);

  return { user, loading, error };
}

/**
 * Hook for public profile data.
 * Accessible by division members.
 */
export function usePublicProfile(uid: string | null, reloadKey = 0): PublicProfileState {
  const [profile, setProfile] = useState<PublicProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<FirestoreError | null>(null);

  useEffect(() => {
    if (!uid) {
      setProfile(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    const unsub = onSnapshot(
      profileDoc(uid),
      (snap) => {
        setProfile(snap.exists() ? { ...(snap.data() as PublicProfile), id: snap.id } : null);
        setError(null);
        setLoading(false);
      },
      (snapshotError) => {
        setProfile(null);
        setError(snapshotError);
        setLoading(false);
      },
    );
    return unsub;
  }, [uid, reloadKey]);

  return { profile, loading, error };
}

/**
 * Creates the signed-in account's users/{uid} document when the server
 * confirms it has none, using the narrow create the security rules allow.
 *
 * Sign-up on both apps relies on the `onUserCreated` blocking function to
 * write that document, and the function runs only on a project with Identity
 * Platform enabled; the targeted deploy workflow does not ship it. Without
 * it, an account that has not yet joined a division by code or accepted an
 * invite has no users document, and the profile page could not load.
 *
 * Reads from the server, not the cache, so being offline throws instead of
 * reading as a missing document.
 */
export async function ensureOwnUserDocument(firebaseUser: FirebaseUser): Promise<'exists' | 'created'> {
  const ref = userDoc(firebaseUser.uid);
  if ((await getDocFromServer(ref)).exists()) return 'exists';
  const email = firebaseUser.email ?? '';
  const displayName = (firebaseUser.displayName?.trim() || email.split('@')[0] || 'Player').slice(0, 100);
  const now = Date.now();
  // Field for field what the rules' `allow create` on users/{userId} accepts.
  await setDoc(ref, {
    id: firebaseUser.uid,
    displayName,
    email,
    phone: null,
    avatarUrl: null,
    contactPreferences: { allowEmail: true, allowSMS: false, allowInApp: true },
    role: 'player',
    divisionId: null,
    fcmTokens: [],
    tipsEnabled: true,
    createdAt: now,
    updatedAt: now,
  } as unknown as User);
  return 'created';
}

/** One player's contact details as their profile shares them with the division. */
export interface PlayerContact {
  id: string;
  displayName: string;
  email?: string;
  phone?: string;
}

/**
 * The email and phone each of `userIds` shares on their profile, for reaching an
 * opponent to schedule a match. A player shares only what their contact preferences
 * allow (the `syncProfileContact` trigger writes the fields), and a profile the caller
 * cannot read is left out rather than reported as an error. Players with nothing to
 * share are left out too.
 */
export function usePlayerContacts(userIds: readonly string[]): PlayerContact[] {
  const key = [...new Set(userIds.filter(Boolean))].sort().join('\u0000');
  const [contacts, setContacts] = useState<Record<string, PlayerContact | null>>({});

  useEffect(() => {
    setContacts({});
    if (!key) return;
    const unsubs = key.split('\u0000').map((id) =>
      onSnapshot(
        profileDoc(id),
        (snap) => {
          const data = snap.exists() ? (snap.data() as PublicProfile) : null;
          const contact =
            data && (data.contactEmail || data.contactPhone)
              ? { id, displayName: data.displayName, email: data.contactEmail, phone: data.contactPhone }
              : null;
          setContacts((current) => ({ ...current, [id]: contact }));
        },
        () => setContacts((current) => ({ ...current, [id]: null })),
      ),
    );
    return () => unsubs.forEach((unsub) => unsub());
  }, [key]);

  return Object.values(contacts).filter((contact): contact is PlayerContact => contact !== null);
}

/** @deprecated Use usePrivateUser or usePublicProfile */
export const useUserProfile = usePublicProfile;

export async function updateUserProfile(uid: string, updates: Partial<User>): Promise<void> {
  const batch = writeBatch(db);
  const now = Date.now();

  // Update private user doc
  // Firestore rejects an update carrying an undefined value, and
  // buildUserProfileUpdates() uses undefined for a cleared field (a player with
  // no phone number, for example), so every such save used to throw. A key
  // passed as undefined now deletes that field; deleting an absent field is a
  // no-op that the rules don't count as a change.
  const privateUpdates: Record<string, unknown> = { updatedAt: now };
  for (const [key, value] of Object.entries(updates)) {
    privateUpdates[key] = value === undefined ? deleteField() : value;
  }
  batch.update(userDoc(uid), privateUpdates);

  // If public fields are changed, sync with profiles doc
  // A mirrored key passed as undefined is deleted from the profile too, so
  // clearing a division doesn't leave profiles/{uid} naming the old one.
  const publicUpdates: Record<string, unknown> = {};
  for (const key of ['displayName', 'avatarUrl', 'divisionId', 'role', 'tutorialDone'] as const) {
    if (!(key in updates)) continue;
    const value = updates[key];
    publicUpdates[key] = value === undefined ? deleteField() : value;
  }

  if (Object.keys(publicUpdates).length > 0) {
    // set+merge (not update) so this still succeeds if profiles/{uid} hasn't been created yet.
    batch.set(profileDoc(uid), { id: uid, ...publicUpdates, updatedAt: now }, { merge: true });
  }

  await batch.commit();
}

/** The rules cap `users/{uid}.fcmTokens` at this many entries. */
const MAX_PUSH_TOKENS = 20;
const REGISTERED_PUSH_TOKEN_STORAGE_KEY = 'tennis:registered-push-token';

/** The token this device registered, so signing out can release it. */
let registeredPushToken: { uid: string; token: string } | null = null;

function persistRegisteredPushToken(entry: { uid: string; token: string } | null): void {
  registeredPushToken = entry;
  try {
    if (typeof localStorage === 'undefined') return;
    if (entry) {
      localStorage.setItem(REGISTERED_PUSH_TOKEN_STORAGE_KEY, JSON.stringify(entry));
    } else {
      localStorage.removeItem(REGISTERED_PUSH_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors (private browsing, React Native without localStorage, etc.).
  }
}

function readRegisteredPushToken(): { uid: string; token: string } | null {
  if (registeredPushToken) return registeredPushToken;
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(REGISTERED_PUSH_TOKEN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<{ uid: string; token: string }>;
    if (typeof parsed.uid === 'string' && typeof parsed.token === 'string') {
      return { uid: parsed.uid, token: parsed.token };
    }
  } catch {
    // Ignore malformed or unavailable storage.
  }
  return null;
}

/**
 * Deliberately does not bump `updatedAt`, and writes nothing when the token is
 * already registered. Any write here rewrites the doc on every launch, which
 * fires the `usePrivateUser` snapshot listener, which hands AuthGate a fresh
 * `profile` identity, which re-runs its redirect effect for a value that did not
 * change.
 *
 * At the rules' cap the oldest tokens give way inside a transaction so two
 * devices registering together do not drop each other's token.
 */
export async function registerFcmToken(uid: string, token: string): Promise<void> {
  persistRegisteredPushToken({ uid, token });
  const ref = userDoc(uid);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    const current = (snap.data()?.fcmTokens ?? []).filter(
      (existing): existing is string => typeof existing === 'string',
    );
    if (current.includes(token)) return;
    if (current.length < MAX_PUSH_TOKENS) {
      tx.update(ref, { fcmTokens: arrayUnion(token) });
      return;
    }
    tx.update(ref, {
      fcmTokens: [...current.slice(-(MAX_PUSH_TOKENS - 1)), token],
    });
  });
}

/**
 * Removes this device's push token from the account it was registered for.
 *
 * Tokens belong to a device, not an account: without this, the next person to
 * sign in on a shared device kept receiving the previous account's
 * notifications, message text included.
 */
export async function releasePushToken(): Promise<void> {
  const registered = readRegisteredPushToken();
  persistRegisteredPushToken(null);
  if (!registered) return;
  await updateDoc(userDoc(registered.uid), { fcmTokens: arrayRemove(registered.token) });
}

/** Signs out of Firebase Auth after releasing this device's push token. */
export async function signOutReleasingPushToken(): Promise<void> {
  try {
    await releasePushToken();
  } catch {
    // Best effort: a failed release must never keep someone signed in.
  }
  await signOut(auth);
}
