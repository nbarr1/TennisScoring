#!/usr/bin/env node
// One-off backfill: fills in the contact details each player shares on their profile.
//
// profiles/{uid}.contactEmail and contactPhone are what division players see to arrange
// a match. The syncProfileContact trigger keeps them in step with users/{uid} on every
// write, but accounts that haven't changed since it was deployed have neither field.
// For every user with a profile, this script writes the same values the trigger would:
// the email while contactPreferences.allowEmail is true, the phone while allowSMS is
// true, and nothing for a roster placeholder, a deleted account, or a merged one.
// Keep the rule below in step with profileContactFields() in
// packages/shared/src/profile/profileUtils.ts.
//
// A dry run by default; pass --write to apply. Safe to run more than once.
//
//   pnpm backfill:profile-contacts            # dry run: counts what would change
//   pnpm backfill:profile-contacts --write    # apply
//
// Credentials: FIREBASE_ADMIN_PROJECT_ID / FIREBASE_ADMIN_CLIENT_EMAIL /
// FIREBASE_ADMIN_PRIVATE_KEY, or Application Default Credentials.
import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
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

function trimmed(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function profileContactFields(user) {
  if (!user) return {};
  if (user.isRegistered === false || user.accountDeleted === true || user.mergedIntoUserId) return {};
  const prefs = user.contactPreferences ?? {};
  return {
    contactEmail: prefs.allowEmail === true ? trimmed(user.email)?.toLowerCase() : undefined,
    contactPhone: prefs.allowSMS === true ? trimmed(user.phone) : undefined,
  };
}

async function main() {
  const isDryRun = !process.argv.includes('--write');
  initializeFirebase();
  const db = getFirestore();
  console.log(`Filling in shared profile contact details (${isDryRun ? 'DRY RUN' : 'WRITE MODE'})...`);

  const [users, profiles] = await Promise.all([db.collection('users').get(), db.collection('profiles').get()]);
  const userById = new Map(users.docs.map((doc) => [doc.id, doc.data()]));

  const updates = [];
  let sharingEmail = 0;
  let sharingPhone = 0;
  for (const profile of profiles.docs) {
    const wanted = profileContactFields(userById.get(profile.id));
    if (wanted.contactEmail) sharingEmail += 1;
    if (wanted.contactPhone) sharingPhone += 1;
    const data = {};
    for (const key of ['contactEmail', 'contactPhone']) {
      if (wanted[key] === profile.get(key)) continue;
      data[key] = wanted[key] ?? FieldValue.delete();
    }
    if (Object.keys(data).length > 0) updates.push({ ref: profile.ref, data: { ...data, updatedAt: Date.now() } });
  }

  console.log(
    `${profiles.size} profile(s): ${sharingEmail} share an email, ${sharingPhone} share a phone, ` +
      `${updates.length} to update.`,
  );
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
