import { HttpsError } from 'firebase-functions/v2/https';

/**
 * The fixed uid prefix of the demo league's accounts (`demo-leader`, `demo-player`),
 * created by `scripts/seed-demo-league.mjs`. Firebase Auth never generates a uid with a
 * hyphen, so only an account created with a chosen uid through the Admin SDK can carry it.
 */
export const DEMO_UID_PREFIX = 'demo-';

type CallableAuth = { uid: string; token: { [key: string]: unknown } } | undefined;

/**
 * True for a demo account: its uid carries the demo prefix, or its token the `demo`
 * claim the seed script sets. Demo passwords are shared with people running a tour, who
 * may be from outside the company, and the accounts skip the sign-up domain check, so
 * they get the demo league and nothing that reaches real players or the outside world.
 */
export function isDemoAccount(auth: CallableAuth): boolean {
  return !!auth && (auth.token.demo === true || auth.uid.startsWith(DEMO_UID_PREFIX));
}

/** Refuses a demo account, naming what it can't do (for example, "send invites"). */
export function assertNotDemoAccount(auth: CallableAuth, action: string): void {
  if (isDemoAccount(auth)) {
    throw new HttpsError('permission-denied', `Demo accounts can't ${action}.`);
  }
}
