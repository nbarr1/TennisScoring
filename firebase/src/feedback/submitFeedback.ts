import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { defineSecret, defineString } from 'firebase-functions/params';
import { createHash } from 'node:crypto';
import { assertVerifiedEmail } from '../auth/verifiedEmail';
import { assertNotDemoAccount } from '../auth/demoAccount';

if (!getApps().length) initializeApp();

const githubToken = defineSecret('GITHUB_TOKEN');
const githubOwner = defineString('GITHUB_OWNER');
const githubRepo = defineString('GITHUB_REPO');
const githubApiUrl = defineString('GITHUB_API_URL', {
  default: 'https://api.github.com',
});
const githubFeedbackLabels = defineString('GITHUB_FEEDBACK_LABELS', {
  default: 'feedback',
});
const callableOptions = {
  secrets: [githubToken],
};

const MAX_TITLE_LENGTH = 120;
const MAX_BODY_LENGTH = 8_000;
const MAX_METADATA_LENGTH = 1_000;
const MAX_LABELS = 10;
const FEEDBACK_RATE_LIMIT = 5;
const FEEDBACK_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

export type SubmitFeedbackInput = {
  title?: unknown;
  body?: unknown;
  labels?: unknown;
  metadata?: unknown;
};

export type SubmitFeedbackResult = {
  issueNumber: number;
  issueUrl: string;
};

type GitHubIssueResponse = {
  number?: unknown;
  html_url?: unknown;
  message?: unknown;
};

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpsError('invalid-argument', `${field} is required.`);
  }
  return value.trim();
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

function rateLimitKey(...parts: string[]): string {
  return createHash('sha256').update(parts.join('|')).digest('hex');
}

function requestClientKey(request: { auth?: { uid?: string } | null; rawRequest?: { ip?: string; headers?: { [key: string]: unknown } } }): string {
  const uid = request.auth?.uid;
  if (uid) return `uid:${uid}`;
  const forwardedFor = request.rawRequest?.headers?.['x-forwarded-for'];
  const forwardedIp = Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor;
  const ip = typeof forwardedIp === 'string'
    ? forwardedIp.split(',')[0].trim()
    : request.rawRequest?.ip;
  return `ip:${ip || 'unknown'}`;
}

async function assertRateLimit(
  db: FirebaseFirestore.Firestore,
  keyParts: string[],
  limit: number,
  windowMs: number,
): Promise<void> {
  const now = Date.now();
  const ref = db.collection('rateLimits').doc(rateLimitKey(...keyParts));
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.data() as { count?: number; resetAt?: number } | undefined;
    const resetAt = typeof data?.resetAt === 'number' ? data.resetAt : 0;
    if (!snap.exists || resetAt <= now) {
      tx.set(ref, {
        count: 1,
        resetAt: now + windowMs,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return;
    }
    const count = typeof data?.count === 'number' ? data.count : 0;
    if (count >= limit) {
      throw new HttpsError('resource-exhausted', 'Too many feedback submissions. Please try again later.');
    }
    tx.update(ref, {
      count: count + 1,
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
}

function getConfiguredValue(param: ReturnType<typeof defineString>, name: string): string {
  const value = param.value().trim();
  if (!value) {
    throw new HttpsError(
      'failed-precondition',
      `${name} must be configured in Firebase Functions config/params.`,
    );
  }
  return value;
}

const ALLOWED_FEEDBACK_LABELS = new Set([
  'bug',
  'feature',
  'feature-request',
  'match-scoring',
  'account',
  'accessibility',
  'general',
  'other',
  'web',
  'mobile',
  'ios',
  'android',
  'feedback',
]);

function normalizeLabels(labels: unknown): string[] {
  const configuredLabels = githubFeedbackLabels
    .value()
    .split(',')
    .map((label) => label.trim())
    .filter(Boolean);

  const requestedLabels = Array.isArray(labels)
    ? labels
        .filter((label): label is string => typeof label === 'string')
        .map((label) => label.trim().toLowerCase())
        .filter((label) => ALLOWED_FEEDBACK_LABELS.has(label))
    : [];

  return Array.from(
    new Set(
      [...configuredLabels, ...requestedLabels]
        .map((label) => label.trim())
        .filter(Boolean)
        .map((label) => truncate(label, 50)),
    ),
  ).slice(0, MAX_LABELS);
}

function metadataAllowsContact(metadata: unknown): boolean {
  return !!(
    metadata &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    (metadata as Record<string, unknown>).allowContact === true
  );
}

/**
 * The only metadata keys that reach the GitHub issue. Everything else the
 * client sends (its user id, email, display name, division, and free-form
 * screen context) stays in the server-only `feedback/{id}` record, which the
 * issue names by id. An allow-list rather than a deny-list, so a key a client
 * adds later can't leak into an issue by default.
 */
export const ISSUE_METADATA_KEYS = [
  'source',
  'path',
  'page',
  'screen',
  'platform',
  'userAgent',
  'appVersion',
  'nativeAppVersion',
  'nativeBuildVersion',
  'allowContact',
] as const;

function metadataRecord(metadata: unknown): Record<string, unknown> {
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : {};
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.trim() ? truncate(value.trim(), MAX_METADATA_LENGTH) : null;
}

export function formatMetadata(metadata: unknown, feedbackId: string): string {
  const record = metadataRecord(metadata);
  const lines = ['---', 'Submitted via Firebase Functions.', `Feedback reference: ${feedbackId}`];
  const entries = ISSUE_METADATA_KEYS.flatMap((key) => {
    const value = record[key];
    if (value === undefined || value === null) return [];
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    return [`- ${key}: ${truncate(serialized, MAX_METADATA_LENGTH)}`];
  });
  if (entries.length) lines.push('', 'Metadata:', ...entries);
  return lines.join('\n');
}

function buildIssueBody(body: string, metadata: unknown, feedbackId: string): string {
  return `${truncate(body, MAX_BODY_LENGTH)}\n\n${formatMetadata(metadata, feedbackId)}`;
}

const GITHUB_FETCH_TIMEOUT_MS = 15_000;

/**
 * Feedback goes to GitHub as an issue, and a player's note can carry anything
 * they type. A public repository would publish it, so the function refuses to
 * post anywhere GitHub doesn't report as private.
 */
async function assertPrivateRepository(apiBaseUrl: string, owner: string, repo: string, token: string) {
  const response = await fetch(
    `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'tennis-scoring-firebase-functions',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
    },
  );
  const repository = (await response.json().catch(() => ({}))) as { private?: unknown };
  if (!response.ok || repository.private !== true) {
    logger.error('Feedback repository is not private or not readable; refusing to post feedback', {
      status: response.status,
      owner,
      repo,
    });
    throw new HttpsError('failed-precondition', 'Feedback is not available right now. Please try again later.');
  }
}

export const submitFeedback = onCall(callableOptions, async (request): Promise<SubmitFeedbackResult> => {
  assertVerifiedEmail(request.auth);
  assertNotDemoAccount(request.auth, 'send feedback');
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in to submit feedback.');
  }

  const db = getFirestore();
  await assertRateLimit(
    db,
    ['submitFeedback', requestClientKey(request)],
    FEEDBACK_RATE_LIMIT,
    FEEDBACK_RATE_LIMIT_WINDOW_MS,
  );

  const data = (request.data ?? {}) as SubmitFeedbackInput;
  const title = truncate(requireNonEmptyString(data.title, 'Feedback title'), MAX_TITLE_LENGTH);
  const body = requireNonEmptyString(data.body, 'Feedback body');
  const owner = getConfiguredValue(githubOwner, 'GITHUB_OWNER');
  const repo = getConfiguredValue(githubRepo, 'GITHUB_REPO');
  const token = githubToken.value().trim();

  if (!token) {
    throw new HttpsError(
      'failed-precondition',
      'GITHUB_TOKEN must be stored in Firebase Functions secret storage.',
    );
  }

  const apiBaseUrl = githubApiUrl.value().replace(/\/+$/, '');
  await assertPrivateRepository(apiBaseUrl, owner, repo, token);

  // Who sent the feedback, and how to reach them when they allowed it, stays in
  // Firestore (closed to clients by the rules). The issue names only this id.
  const record = metadataRecord(data.metadata);
  const allowContact = metadataAllowsContact(data.metadata);
  const feedbackRef = db.collection('feedback').doc();
  await feedbackRef.set({
    uid: request.auth.uid,
    allowContact,
    ...(allowContact
      ? {
          email: request.auth.token.email ?? stringField(record, 'userEmail'),
          displayName: stringField(record, 'userDisplayName') ?? request.auth.token.name ?? null,
        }
      : {}),
    divisionId: stringField(record, 'divisionId'),
    title,
    createdAt: FieldValue.serverTimestamp(),
  });

  let response: Response;
  try {
    response = await fetch(
      `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'tennis-scoring-firebase-functions',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({
          title,
          body: buildIssueBody(body, data.metadata, feedbackRef.id),
          labels: normalizeLabels(data.labels),
        }),
        signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
      },
    );
  } catch (error) {
    await feedbackRef.delete().catch(() => {});
    logger.error('GitHub issue creation request failed', {
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    throw new HttpsError('unavailable', 'Could not submit feedback right now. Please try again later.');
  }

  const responseBody = (await response.json().catch(() => ({}))) as GitHubIssueResponse;
  if (!response.ok) {
    await feedbackRef.delete().catch(() => {});
    logger.error('GitHub issue creation failed', {
      status: response.status,
      message: responseBody.message,
    });
    throw new HttpsError('internal', 'Could not submit feedback. Please try again later.');
  }

  if (typeof responseBody.number !== 'number' || typeof responseBody.html_url !== 'string') {
    await feedbackRef.delete().catch(() => {});
    logger.error('GitHub issue creation returned an unexpected payload', responseBody);
    throw new HttpsError('internal', 'Feedback was submitted but GitHub returned an unexpected response.');
  }

  await feedbackRef.set({ issueNumber: responseBody.number }, { merge: true });

  return {
    issueNumber: responseBody.number,
    issueUrl: responseBody.html_url,
  };
});
