import * as functions from 'firebase-functions/v2';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { getApps, initializeApp } from 'firebase-admin/app';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import type { Match, User } from '@tennis/shared';
import {
  EMPTY_STATS,
  formatScoreDisplay,
  formatDoublesTeamName,
  sidePlayerIds,
  sideDisplayName,
} from '@tennis/shared';

if (!getApps().length) initializeApp();

export const generateMatchReport = functions.firestore.onDocumentWritten(
  'matches/{matchId}',
  async (event) => {
    const before = event.data?.before?.data() as Match | undefined;
    const after = event.data?.after?.data() as Match | undefined;

    if (!after || after.status !== 'completed') return;
    if (after.reportUrl) return; // Already generated
    // A result that stays completed is rebuilt only when its report was just
    // removed, which is how an approved appeal asks for one for the new score.
    if (before?.status === 'completed' && !before.reportUrl) return;

    const matchId = event.params.matchId;
    await createAndStoreReport(matchId, after);
  },
);

async function createAndStoreReport(matchId: string, match: Match) {
  const db = getFirestore();

  // Resolve each side's name from its roster, so a doubles report reads
  // "Ann Smith / Bob Jones" rather than only the side's first player.
  const resolveSideName = async (side: 'player1' | 'player2', fallback: string) => {
    if (side === 'player2' && match.player2IsGuest) {
      return match.player2Name ?? fallback;
    }
    const ids = sidePlayerIds(match, side);
    const snaps = await Promise.all(ids.map((id) => db.collection('users').doc(id).get()));
    const names = snaps
      .map((snap) => (snap.data() as User | undefined)?.displayName?.trim())
      .filter((name): name is string => !!name);
    if (names.length === ids.length && names.length > 0) {
      return formatDoublesTeamName(names);
    }
    return sideDisplayName(match, side) || fallback;
  };

  const [p1Name, p2Name] = await Promise.all([
    resolveSideName('player1', 'Player 1'),
    resolveSideName('player2', 'Guest'),
  ]);
  const p1Stats = { ...EMPTY_STATS, ...match.stats?.player1 };
  const p2Stats = { ...EMPTY_STATS, ...match.stats?.player2 };
  const pct = (won: number, total: number) => (total > 0 ? `${Math.round((won / total) * 100)}%` : '—');
  const duration = (ms?: number) => {
    if (ms === undefined) return '—';
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return hours > 0
      ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
      : `${minutes}:${String(seconds).padStart(2, '0')}`;
  };

  const pdfDoc = await PDFDocument.create();
  let page = pdfDoc.addPage([595, 842]); // A4
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const { height } = page.getSize();
  const encodable = new Set(font.getCharacterSet());

  let y = height - 60;
  const ensureSpace = (needed = 24) => {
    if (y - needed < 60) {
      page = pdfDoc.addPage([595, 842]);
      y = height - 60;
    }
  };
  const clip = (text: string, maxLen: number) =>
    text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;

  const draw = (
    text: string,
    x: number,
    size: number,
    bold = false,
    color = rgb(0, 0, 0),
  ) => {
    page.drawText(toEncodableText(text, encodable), {
      x,
      y,
      size,
      font: bold ? fontBold : font,
      color,
    });
  };

  // Header
  draw('Tennis League — Match Report', 60, 20, true, rgb(0.1, 0.4, 0.1));
  y -= 35;
  draw(new Date().toLocaleDateString('en-US', { dateStyle: 'long' }), 60, 11);
  y -= 30;

  // Players
  const winnerName =
    match.winner === 'player1' ? p1Name : match.winner === 'player2' ? p2Name : '—';
  const loserName =
    match.winner === 'player1' ? p2Name : match.winner === 'player2' ? p1Name : '—';
  draw(`Winner: ${clip(winnerName, 60)}`, 60, 14, true);
  y -= 20;
  draw(`Opponent: ${clip(loserName, 60)}`, 60, 14);
  y -= 30;

  // Score
  draw('Final Score', 60, 13, true);
  y -= 18;
  draw(formatScoreDisplay(match.liveScore), 60, 13);
  y -= 30;

  // Set breakdown
  draw('Set Breakdown', 60, 13, true);
  y -= 18;
  for (const [index, set] of match.liveScore.sets
    .filter((s) => s.winner)
    .entries()) {
    ensureSpace(18);
    let setStr = `  Set ${index + 1}: ${set.player1Games}–${set.player2Games}`;
    if (set.matchTiebreak && set.tiebreak) {
      setStr = `  Set ${index + 1}: match tiebreak ${set.tiebreak.player1Points}–${set.tiebreak.player2Points}`;
    } else if (set.tiebreak) {
      const loserPts =
        set.winner === 'player1'
          ? set.tiebreak.player2Points
          : set.tiebreak.player1Points;
      setStr += ` (${loserPts})`;
    }
    draw(
      setStr + `  — ${clip(set.winner === 'player1' ? p1Name : p2Name, 36)} won`,
      60,
      11,
    );
    y -= 16;
  }
  y -= 14;

  // Stats
  ensureSpace(40);
  draw('Match Statistics', 60, 13, true);
  y -= 18;
  const statRows: [string, string, string][] = [
    ['', clip(p1Name, 18), clip(p2Name, 18)],
    [
      'Receiving Pts Won',
      pct(p1Stats.receivingPointsWon, p1Stats.receivingPointsTotal),
      pct(p2Stats.receivingPointsWon, p2Stats.receivingPointsTotal),
    ],
    [
      'Break Pts Won',
      `${p1Stats.breakPointsWon}/${p1Stats.breakPointsFaced}`,
      `${p2Stats.breakPointsWon}/${p2Stats.breakPointsFaced}`,
    ],
    ...(match.advancedStatsEnabled
      ? ([
          ['Aces', String(p1Stats.aces), String(p2Stats.aces)],
          ['Double Faults', String(p1Stats.doubleFaults), String(p2Stats.doubleFaults)],
          ['Winners', String(p1Stats.winners), String(p2Stats.winners)],
          ['Unforced Errors', String(p1Stats.unforcedErrors), String(p2Stats.unforcedErrors)],
        ] as [string, string, string][])
      : []),
  ];
  for (const [label, v1, v2] of statRows) {
    ensureSpace(18);
    const isBold = label === '';
    draw(label, 60, 11, isBold);
    draw(v1, 300, 11, isBold);
    draw(v2, 430, 11, isBold);
    y -= 16;
  }

  y -= 10;
  ensureSpace(34);
  draw('Elapsed Time', 60, 13, true);
  y -= 18;
  for (const set of match.liveScore.sets.filter((s) => s.winner)) {
    ensureSpace(18);
    draw(`Set ${set.setNumber + 1}: ${duration(set.durationMs)}`, 60, 11);
    y -= 16;
  }
  ensureSpace(18);
  draw(`Match: ${duration(match.matchDurationMs)}`, 60, 11, true);

  // Footer
  y = 40;
  page.drawText('Generated by Tennis League App', {
    x: 60,
    y,
    size: 9,
    font,
    color: rgb(0.5, 0.5, 0.5),
  });

  const pdfBytes = await pdfDoc.save();
  const bucket = getStorage().bucket();
  const file = bucket.file(`reports/${matchId}.pdf`);
  await file.save(Buffer.from(pdfBytes), { contentType: 'application/pdf' });

  const [signedUrl] = await file.getSignedUrl({
    action: 'read',
    expires: Date.now() + 365 * 24 * 60 * 60 * 1000, // 1 year
  });

  await getFirestore()
    .collection('matches')
    .doc(matchId)
    .update({ reportUrl: signedUrl });
}

// Letters with no Unicode decomposition to a base letter.
const LATIN_FALLBACKS: Record<string, string> = {
  Ł: 'L', ł: 'l', Đ: 'D', đ: 'd', Ħ: 'H', ħ: 'h', ı: 'i', Ŧ: 'T', ŧ: 't',
};

/**
 * The standard Helvetica fonts only encode Windows-1252, and pdf-lib throws
 * on any other character, which left the report for a player named "Łukasz"
 * (or one with a non-Latin name or an emoji) never generated. Characters the
 * font can't encode are reduced to their base letter where one exists and
 * replaced with "?" otherwise.
 */
export function toEncodableText(text: string, encodable: Set<number>): string {
  let result = '';
  for (const char of text) {
    if (encodable.has(char.codePointAt(0)!)) {
      result += char;
      continue;
    }
    const base = (LATIN_FALLBACKS[char] ?? char.normalize('NFKD')).replace(/\p{M}/gu, '');
    const baseChars = [...base];
    result +=
      baseChars.length > 0 && baseChars.every((c) => encodable.has(c.codePointAt(0)!))
        ? base
        : '?';
  }
  return result;
}
