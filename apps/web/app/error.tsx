'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { buttonClassName, buttonStyle } from './shared/Button';
import { color, space, type } from './shared/tokens';

export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('Route error boundary caught:', error);
  }, [error]);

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
        <h1 style={{ ...type.display, color: color.ink, margin: 0 }}>Something went wrong</h1>
        <p style={{ ...type.body, color: color.textMuted, margin: 0 }}>
          We couldn&apos;t load this page. Try again, or head back to your dashboard.
        </p>
        <div style={{ display: 'flex', gap: space.sm, flexWrap: 'wrap', justifyContent: 'center' }}>
          <button type="button" onClick={reset} className={buttonClassName('primary')} style={buttonStyle('primary')}>
            Try again
          </button>
          <Link href="/dashboard" className={buttonClassName('secondary')} style={buttonStyle('secondary')}>
            Go to dashboard
          </Link>
        </div>
      </div>
    </main>
  );
}
