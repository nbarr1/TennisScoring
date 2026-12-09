#!/usr/bin/env node
// One-off backfill: fills in profiles/{uid}.divisionIds for accounts that existed before
// the syncProfileDivisions trigger.
//
// divisionIds lists every division whose roster (playerIds or leaderIds) holds the
// account. The profile rules let players who share one of those divisions read the
// profile, which is what keeps a player whose active division is another one visible
// to their opponents. The trigger keeps the list current on every roster change; this
// script writes the same value for every existing profile.
//
// A dry run by default; pass --write to apply. Safe to run more than once.
//
//   pnpm backfill:profile-divisions            # dry run: counts what would change
//   pnpm backfill:profile-divisions --write    # apply
//
// Credentials: FIREBASE_ADMIN_PROJECT_ID / FIREBASE_ADMIN_CLIENT_EMAIL /
// FIREBASE_ADMIN_PRIVATE_KEY, or Application Default Credentials.
import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import process from 'node:process';

const WRITE_LIMIT = 400;

function serviceAccountFromEnvVars() {
  const projectId = process.env.FIREBASE_ADMIN_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_ADMIN_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_ADMIN_PRIVATE_KEY;
  if (!projectId || !clientEmail || !privateKey) return null;
  return { projectId, clientEmail, privateKey: privateKey.replace(/\\n/g, '\n') };
}

function initializeFirebase() {
  if (getApps().length) return;
  const serviceAccount = serviceAccountFromEnvVars();
  initializeApp({ credential: serviceAccount ? cert(serviceAccount) : applicationDefault() });
}

function sameMembers(a, b) {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

async function main() {
  const isDryRun = !process.argv.includes('--write');
  initializeFirebase();
  const db = getFirestore();
  console.log(`Filling in profile division lists (${isDryRun ? 'DRY RUN' : 'WRITE MODE'})...`);

  const [divisions, profiles] = await Promise.all([db.collection('divisions').get(), db.collection('profiles').get()]);
  const divisionIdsByUser = new Map();
  for (const division of divisions.docs) {
    const roster = new Set([...(division.get('playerIds') ?? []), ...(division.get('leaderIds') ?? [])]);
    for (const uid of roster) {
      if (typeof uid !== 'string') continue;
      divisionIdsByUser.set(uid, [...(divisionIdsByUser.get(uid) ?? []), division.id]);
    }
  }

  const updates = [];
  for (const profile of profiles.docs) {
    const wanted = (divisionIdsByUser.get(profile.id) ?? []).sort();
    const current = Array.isArray(profile.get('divisionIds')) ? profile.get('divisionIds') : [];
    if (sameMembers(wanted, current)) continue;
    updates.push({ ref: profile.ref, data: { divisionIds: wanted } });
  }

  console.log(`${profiles.size} profile(s), ${divisions.size} division(s): ${updates.length} to update.`);
  if (isDryRun) {
    console.log('Dry run complete. Use --write to apply changes.');
    return;
  }

  for (let i = 0; i < updates.length; i += WRITE_LIMIT) {
    const batch = db.batch();
    updates.slice(i, i + WRITE_LIMIT).forEach(({ ref, data }) => batch.update(ref, data));
    await batch.commit();
    console.log(`Committed ${Math.min(i + WRITE_LIMIT, updates.length)} of ${updates.length} update(s).`);
  }
  console.log('Backfill complete.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
