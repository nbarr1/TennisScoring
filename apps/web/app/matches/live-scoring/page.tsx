import type { Metadata } from "next";
import Link from "next/link";
import { IconArrowLeft } from "@tabler/icons-react";
import { AppNav, appNavStyles } from "../../shared/AppNav";
import { color, pageMainStyle, space, target, type, width } from "../../shared/tokens";

// Explains live scoring in the mobile app. Everything here describes the
// mobile match screen (apps/mobile/app/match/[id].tsx and
// components/live-scoring/), so a change to its labels or behavior should be
// mirrored in this copy. A static segment, so it takes precedence over
// matches/[id].

export const metadata: Metadata = {
  title: "Live scoring in the mobile app · Tennis League",
  description: "How to start a match, score each point, undo a mistake, keep scoring without a signal, and use a Wear OS watch.",
};

export default function LiveScoringGuidePage(): React.JSX.Element {
  return (
    <div style={styles.page}>
      <AppNav active="matches" />

      <main style={styles.main}>
        <Link href="/matches" className="tl-link" style={styles.backLink}>
          <IconArrowLeft size={18} aria-hidden="true" />
          Back to matches
        </Link>

        <article>
          <h1 style={styles.title}>Live scoring in the mobile app</h1>
          <p style={styles.intro}>
            The Tennis League mobile app keeps score point by point while you play. You tap the player who won each
            point, and the app tracks games, sets, tiebreaks, and who serves next. Everyone in your division can follow
            the score as it changes, here on the web or in the app.
          </p>

          <section aria-labelledby="live-start" style={styles.section}>
            <h2 id="live-start" style={styles.sectionTitle}>Start a match</h2>
            <p style={styles.paragraph}>You can start live scoring in either of two ways:</p>
            <ul style={styles.list}>
              <li>
                <strong>A new match:</strong> on the <strong>Matches</strong> tab, select <strong>New match</strong>,
                then <strong>Start live scoring</strong>. Choose your opponent, a division player or a guest, and select{" "}
                <strong>Start match</strong>.
              </li>
              <li>
                <strong>A scheduled match:</strong> open the match from the <strong>Matches</strong> tab. A scheduled
                match opens on the start screen.
              </li>
            </ul>
            <p style={styles.paragraph}>Then, on the start screen:</p>
            <ol style={styles.list}>
              <li>Select the player who serves first.</li>
              <li>
                Optionally, turn on <strong>Advanced stats</strong> to record how each point was won.
              </li>
              <li>
                Select <strong>Start match</strong>.
              </li>
            </ol>
            <p style={styles.paragraph}>
              Only the players in a match can start and score it. Anyone else who opens it sees the score update but
              can&apos;t change it.
            </p>
          </section>

          <section aria-labelledby="live-score" style={styles.section}>
            <h2 id="live-score" style={styles.sectionTitle}>Score each point</h2>
            <p style={styles.paragraph}>
              The scoreboard shows one row for each player. Tap a player&apos;s row to give them the point. The row
              also shows who is serving and from which court, deuce or ad.
            </p>
            <p style={styles.paragraph}>
              The band between the two rows calls out the moment in the match: deuce, advantage, break point, set
              point, match point, a tiebreak, or a change of ends. When you change ends, select <strong>Swap</strong>{" "}
              to put each player&apos;s row on the side of the court they&apos;re playing from.
            </p>
            <p style={styles.paragraph}>
              <strong style={styles.term}>With advanced stats on:</strong> after you tap a row, choose{" "}
              <strong>Point</strong>, <strong>Ace</strong>, <strong>Winner</strong>, or{" "}
              <strong>Opponent error</strong>. Ace appears only for the server. Select <strong>Cancel</strong> to
              score nothing, which recovers a stray tap.
            </p>
            <p style={styles.paragraph}>
              <strong style={styles.term}>Rule tips:</strong> to have the app explain deuce, tiebreaks, and changeovers
              as they happen, turn on <strong>Rule tips</strong> in <strong>Match options</strong>, the menu at the
              top of the scoreboard.
            </p>
          </section>

          <section aria-labelledby="live-undo" style={styles.section}>
            <h2 id="live-undo" style={styles.sectionTitle}>Fix a mistake</h2>
            <p style={styles.paragraph}>
              To take back the last point, press and hold <strong>Hold to undo</strong> under the scoreboard until the
              bar fills. The bar shows the score you&apos;ll go back to. Undo takes back one point, the most recent
              one.
            </p>
            <p style={styles.paragraph}>
              After the last point of the match, you can correct the set scores with <strong>Edit score</strong> in{" "}
              <strong>Match options</strong> before you submit the result.
            </p>
          </section>

          <section aria-labelledby="live-offline" style={styles.section}>
            <h2 id="live-offline" style={styles.sectionTitle}>Keep scoring without a signal</h2>
            <p style={styles.paragraph}>
              Courts don&apos;t always have good reception. If a point can&apos;t reach the server, the app saves it on
              your phone, adds it to the scoreboard, and lets you keep scoring. A banner shows how many points are
              waiting.
            </p>
            <ul style={styles.list}>
              <li>Saved points are sent in order as soon as the connection is back.</li>
              <li>
                To try sending them right away, select <strong>Send now</strong> on the banner.
              </li>
              <li>
                If match point is among the saved points, the match ends once they reach the server. Then submit the
                result as usual.
              </li>
              <li>
                If the app asks you to <strong>Retry point</strong>, retrying is safe: the same point can&apos;t be
                counted twice.
              </li>
            </ul>
          </section>

          <section aria-labelledby="live-watch" style={styles.section}>
            <h2 id="live-watch" style={styles.sectionTitle}>Score from a Wear OS watch</h2>
            <p style={styles.paragraph}>
              With the Tennis League watch app installed on a paired Wear OS watch, you can score without taking out
              your phone.
            </p>
            <ol style={styles.list}>
              <li>
                Start or open the match on your phone, then select <strong>Open on watch</strong>, on the start screen
                or in <strong>Match options</strong>.
              </li>
              <li>Tap a player on the watch to give them the point.</li>
              <li>
                To take back the last point, press and hold <strong>Hold to undo</strong> on the watch.
              </li>
            </ol>
            <p style={styles.paragraph}>
              The watch scores through your phone, so keep the phone nearby with the match open. On a watch that
              belongs to someone who isn&apos;t playing, the score is view only.
            </p>
          </section>

          <section aria-labelledby="live-finish" style={styles.section}>
            <h2 id="live-finish" style={styles.sectionTitle}>Finish the match</h2>
            <ol style={styles.list}>
              <li>
                When the last point is scored, the match screen moves to the report step. Select{" "}
                <strong>Submit match report</strong>.
              </li>
              <li>
                Your opponent confirms or disputes the score. A report nobody answers within 48 hours is confirmed
                automatically.
              </li>
              <li>Once the result is confirmed, the standings update.</li>
            </ol>
            <p style={styles.paragraph}>
              A confirmed live-scored match shows its statistics, such as break points won, and with advanced stats on,
              aces and winners as well.
            </p>
          </section>

          <section aria-labelledby="live-web" style={styles.section}>
            <h2 id="live-web" style={styles.sectionTitle}>Follow a match on the web</h2>
            <p style={styles.paragraph}>
              Open any match in progress from the{" "}
              <Link href="/matches" className="tl-link" style={styles.inlineLink}>
                Matches
              </Link>{" "}
              page to watch the score update as the players record points.
            </p>
          </section>
        </article>
      </main>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  page: appNavStyles.page,
  main: pageMainStyle(width.reading, space.xxxl),
  backLink: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.sm,
    minHeight: target.min,
    marginBottom: space.lg,
    color: color.clubhouseGreen,
    fontWeight: 600,
  },
  title: { ...type.display, color: color.clubhouseGreen, margin: 0 },
  intro: { fontSize: 18, lineHeight: 1.6, color: color.ink, margin: `${space.md}px 0 0`, maxWidth: "60ch" },
  section: {
    marginTop: space.xxl,
    paddingTop: space.xl,
    borderTop: `1px solid ${color.border}`,
  },
  sectionTitle: { ...type.headline, color: color.clubhouseGreen, margin: `0 0 ${space.md}px` },
  list: {
    ...type.body,
    lineHeight: 1.65,
    color: color.ink,
    margin: `0 0 ${space.md}px`,
    paddingLeft: space.xl,
    maxWidth: "60ch",
  },
  paragraph: { ...type.body, lineHeight: 1.65, color: color.ink, margin: `0 0 ${space.md}px`, maxWidth: "60ch" },
  term: { fontWeight: 600 },
  inlineLink: { color: color.clubhouseGreen, fontWeight: 500 },
};
