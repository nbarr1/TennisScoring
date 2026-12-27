'use client';

import { useEffect } from 'react';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('Global error boundary caught:', error);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'grid',
          placeItems: 'center',
          fontFamily: 'system-ui, -apple-system, sans-serif',
          padding: '24px',
          textAlign: 'center',
        }}
      >
        <main style={{ maxWidth: 440 }}>
          <h1 style={{ marginBottom: 12 }}>Something went wrong</h1>
          <p style={{ marginBottom: 20, opacity: 0.75 }}>
            An unexpected error occurred. Reload or try again in a moment.
          </p>
          <button
            type="button"
            onClick={reset}
            style={{
              padding: '10px 18px',
              borderRadius: 8,
              border: '1px solid currentColor',
              background: 'transparent',
              cursor: 'pointer',
              fontSize: 15,
            }}
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
