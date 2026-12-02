#!/usr/bin/env node
// One-off migration: moves the email and phone copies off membership documents.
//
// Membership documents (divisions/{id}/memberships/{membershipId}) are readable by every
// rostered player in the division, and older writes stored `emailSnapshot` and
// `phoneSnapshot` on them. Contact details now live in the leader-only
// divisions/{id}/memberContacts/{userId} record. For every membership this script:
//
//   1. copies the snapshot into memberContacts/{userId}, for a membership that is still
//      rostered (active or waitlisted) and only for fields the record doesn't already hold;
//   2. deletes `emailSnapshot` and `phoneSnapshot` from the membership, rostered or not.
//
// A dry run by default; pass --write to apply. Safe to run more than once.
//
//   pnpm migrate:membership-contacts            # dry run: counts what would change
//   pnpm migrate:membership-contacts --write    # apply
//
// Credentials: FIREBASE_ADMIN_PROJECT_ID / FIREBASE_ADMIN_CLIENT_EMAIL /
// FIREBASE_ADMIN_PRIVATE_KEY, or Application Default Credentials.
import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import process from 'node:process';

const WRITE_LIMIT = 400;
const ROSTERED = new Set(['active', 'waitlisted']);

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

function clean(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

async function main() {
  const isDryRun = !process.argv.includes('--write');
  initializeFirebase();
  const db = getFirestore();
  console.log(`Moving membership contact details (${isDryRun ? 'DRY RUN' : 'WRITE MODE'})...`);

  const operations = [];
  let contactRecords = 0;
  let scrubbedMemberships = 0;

  const divisions = await db.collection('divisions').get();
  for (const division of divisions.docs) {
    const memberships = await division.ref.collection('memberships').get();
    // Newest first, so the contact record takes the most recent copy when a player has several.
    const withContacts = memberships.docs
      .filter((doc) => doc.get('emailSnapshot') !== undefined || doc.get('phoneSnapshot') !== undefined)
      .sort((a, b) => Number(b.get('updatedAt')?.toMillis?.() ?? b.get('updatedAt') ?? 0) -
        Number(a.get('updatedAt')?.toMillis?.() ?? a.get('updatedAt') ?? 0));
    if (withContacts.length === 0) continue;

    const contactByUser = new Map();
    for (const doc of withContacts) {
      const userId = clean(doc.get('userId'));
      if (userId && ROSTERED.has(doc.get('status'))) {
        const pending = contactByUser.get(userId) ?? {};
        contactByUser.set(userId, {
          email: pending.email ?? clean(doc.get('emailSnapshot'))?.toLowerCase(),
          phone: pending.phone ?? clean(doc.get('phoneSnapshot')),
        });
      }
      operations.push({
        kind: 'update',
        ref: doc.ref,
        data: { emailSnapshot: FieldValue.delete(), phoneSnapshot: FieldValue.delete() },
      });
      scrubbedMemberships += 1;
    }

    for (const [userId, contact] of contactByUser) {
      const ref = division.ref.collection('memberContacts').doc(userId);
      const existing = (await ref.get()).data() ?? {};
      const data = {
        ...(contact.email && !existing.email ? { email: contact.email } : {}),
        ...(contact.phone && !existing.phone ? { phone: contact.phone } : {}),
      };
      if (Object.keys(data).length === 0) continue;
      operations.push({
        kind: 'set',
        ref,
        data: { ...data, userId, divisionId: division.id, updatedAt: FieldValue.serverTimestamp() },
      });
      contactRecords += 1;
    }
    console.log(`${division.id}: ${withContacts.length} membership(s) to scrub, ${contactByUser.size} rostered player(s).`);
  }

  console.log(`Total: ${scrubbedMemberships} membership(s) to scrub, ${contactRecords} contact record(s) to write.`);
  if (isDryRun) {
    console.log('Dry run complete. Use --write to apply changes.');
    return;
  }

  // Every contact record is written before any membership is scrubbed, so an interrupted
  // run never loses a contact; rerun it to finish.
  const ordered = [...operations.filter((op) => op.kind === 'set'), ...operations.filter((op) => op.kind === 'update')];
  for (let i = 0; i < ordered.length; i += WRITE_LIMIT) {
    const batch = db.batch();
    ordered.slice(i, i + WRITE_LIMIT).forEach((op) => {
      if (op.kind === 'set') batch.set(op.ref, op.data, { merge: true });
      else batch.update(op.ref, op.data);
    });
    await batch.commit();
    console.log(`Committed ${Math.min(i + WRITE_LIMIT, ordered.length)} of ${ordered.length} write(s).`);
  }
  console.log('Migration complete.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
