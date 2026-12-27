import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { isAdminRole } from '@tennis/shared';
import { assertVerifiedEmail } from '../auth/verifiedEmail';

if (!getApps().length) initializeApp();

type ResolveMessageReportInput = {
  reportId?: unknown;
  action?: unknown;
};

const MAX_BATCH_WRITES = 450;

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * HTTPS callable: a division leader or admin resolves a pending message report,
 * either dismissing it or removing the reported message.
 *
 * Removal runs here, with the Admin SDK, because the rules cannot authorize it
 * for direct messages: those channels carry no divisionId, so a leader is
 * neither a participant nor a leader of the channel, and the client-side delete
 * was always denied. For direct messages, non-admin leaders may only moderate
 * if the other participant also belongs to the reported division.
 */
export const resolveMessageReport = onCall(async (request) => {
  assertVerifiedEmail(request.auth);
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in to resolve reports.');
  }
  const { reportId, action } = (request.data ?? {}) as ResolveMessageReportInput;
  if (typeof reportId !== 'string' || !reportId.trim() || (action !== 'dismiss' && action !== 'remove')) {
    throw new HttpsError('invalid-argument', 'A report id and an action of dismiss or remove are required.');
  }

  const db = getFirestore();
  const uid = request.auth.uid;
  const reportRef = db.collection('messageReports').doc(reportId.trim());
  const reportSnap = await reportRef.get();
  const report = reportSnap.data();
  if (!report) {
    throw new HttpsError('not-found', 'Report not found.');
  }
  if (report.status !== 'pending') {
    throw new HttpsError('failed-precondition', 'This report has already been resolved.');
  }

  const channelRef = db.collection('channels').doc(report.channelId);
  const [actorSnap, divisionSnap, channelSnap] = await Promise.all([
    db.collection('users').doc(uid).get(),
    typeof report.divisionId === 'string' && report.divisionId
      ? db.collection('divisions').doc(report.divisionId).get()
      : Promise.resolve(null),
    channelRef.get(),
  ]);
  const actorIsAdmin = isAdminRole(actorSnap.data()?.role);
  const divisionData = divisionSnap?.data();
  const isLeader = stringList(divisionData?.leaderIds).includes(uid);
  if (!actorIsAdmin && !isLeader) {
    throw new HttpsError('permission-denied', 'Only division leaders and admins can resolve reports.');
  }

  // For direct channels, non-admin leaders can only act when every participant
  // belongs to the division they lead, so a reporter cannot expose a private DM
  // with an outsider by filing it under another division they share.
  const channelData = channelSnap.data();
  if (!actorIsAdmin && channelData?.type === 'direct') {
    const participantIds = stringList(channelData.participantIds);
    const rosterIds = new Set([
      ...stringList(divisionData?.playerIds),
      ...stringList(divisionData?.leaderIds),
    ]);
    const allInDivision = participantIds.length > 0 && (
      await Promise.all(
        participantIds.map(async (participantId) => {
          if (rosterIds.has(participantId)) return true;
          const userSnap = await db.collection('users').doc(participantId).get();
          return userSnap.data()?.divisionId === report.divisionId;
        }),
      )
    ).every(Boolean);
    if (!allInDivision) {
      throw new HttpsError(
        'permission-denied',
        'Only app admins can resolve reports for direct messages that include players outside your division.',
      );
    }
  }

  const resolvedAt = Date.now();
  const nextStatus = action === 'remove' ? 'removed' : 'dismissed';

  // Claim the report atomically before mutating channel messages so two leaders
  // clicking at once cannot double-resolve or delete after another dismissed.
  await db.runTransaction(async (tx) => {
    const current = (await tx.get(reportRef)).data();
    if (!current) {
      throw new HttpsError('not-found', 'Report not found.');
    }
    if (current.status !== 'pending') {
      throw new HttpsError('failed-precondition', 'This report has already been resolved.');
    }
    tx.update(reportRef, {
      status: nextStatus,
      resolvedBy: uid,
      resolvedAt,
    });
  });

  if (action === 'remove') {
    await channelRef.collection('messages').doc(report.messageId).delete();

    // The channel list previews lastMessage, which would otherwise keep showing
    // the removed text.
    const channel = (await channelRef.get()).data();
    const last = channel?.lastMessage;
    if (last && last.senderId === report.messageSenderId && last.content === report.messageContent) {
      const latest = await channelRef.collection('messages').orderBy('createdAt', 'desc').limit(1).get();
      const next = latest.docs[0]?.data();
      await channelRef.update({
        lastMessage: next
          ? {
              content: next.content,
              senderId: next.senderId,
              senderName: next.senderName,
              timestamp: next.createdAt,
            }
          : FieldValue.delete(),
      });
    }

    // Other pending reports of the same message are settled by its removal.
    const siblings = await db
      .collection('messageReports')
      .where('channelId', '==', report.channelId)
      .where('messageId', '==', report.messageId)
      .where('status', '==', 'pending')
      .get();
    const toUpdate = siblings.docs.filter((doc) => doc.id !== reportRef.id);
    for (let i = 0; i < toUpdate.length; i += MAX_BATCH_WRITES) {
      const batch = db.batch();
      toUpdate.slice(i, i + MAX_BATCH_WRITES).forEach((doc) => {
        batch.update(doc.ref, { status: 'removed', resolvedBy: uid, resolvedAt });
      });
      await batch.commit();
    }
  }

  return { success: true };
});
