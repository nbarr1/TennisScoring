import Link from 'next/link';
import { color, radius, space, type } from './shared/tokens';

export default function NotFoundPage() {
  return (
    <main
      style={{
        minHeight: '70vh',
        display: 'grid',
        placeItems: 'center',
        padding: space.xl,
        textAlign: 'center',
      }}
    >
      <div style={{ maxWidth: 440, display: 'grid', gap: space.md, justifyItems: 'center' }}>
        <h1 style={{ ...type.display, color: color.ink, margin: 0 }}>Page not found</h1>
        <p style={{ ...type.body, color: color.textMuted, margin: 0 }}>
          That page doesn&apos;t exist or may have moved.
        </p>
        <Link
          href="/dashboard"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            minHeight: 44,
            padding: `${space.sm}px ${space.lg}px`,
            borderRadius: radius.md,
            background: color.clubhouseGreen,
            color: '#fff',
            fontWeight: 600,
            textDecoration: 'none',
          }}
        >
          Go to dashboard
        </Link>
      </div>
    </main>
  );
}
