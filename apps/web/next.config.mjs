const allowPreviewTools =
  process.env.NODE_ENV !== 'production' ||
  process.env.VERCEL_ENV === 'preview' ||
  process.env.VERCEL_ENV === 'development';

const scriptSrc = [
  "'self'",
  "'unsafe-inline'",
  ...(allowPreviewTools ? ["'unsafe-eval'", 'https://vercel.live'] : []),
  'https://www.gstatic.com',
].join(' ');

const styleSrc = [
  "'self'",
  "'unsafe-inline'",
  ...(allowPreviewTools ? ['https://vercel.live'] : []),
].join(' ');

const imgSrc = [
  "'self'",
  'data:',
  'blob:',
  'https://firebasestorage.googleapis.com',
  ...(allowPreviewTools ? ['https://vercel.live', 'https://vercel.com'] : []),
].join(' ');

const fontSrc = [
  "'self'",
  ...(allowPreviewTools ? ['https://vercel.live', 'https://assets.vercel.com'] : []),
].join(' ');

const connectSrc = [
  "'self'",
  'https://*.googleapis.com',
  'https://*.firebaseio.com',
  'wss://*.firebaseio.com',
  'https://fcm.googleapis.com',
  'https://*.cloudfunctions.net',
  ...(allowPreviewTools ? ['https://vercel.live', 'wss://ws-us3.pusher.com'] : []),
].join(' ');

const frameSrc = allowPreviewTools ? 'https://vercel.live' : "'none'";

/** @type {import('next').NextConfig} */
const config = {
  transpilePackages: ['@tennis/shared', '@tennis/firebase-client'],
  serverExternalPackages: ['firebase-admin'],
  async rewrites() {
    return [
      {
        source: '/favicon.ico',
        destination: '/favicon.svg',
      },
      {
        source: '/firebase-messaging-sw.js',
        destination: '/api/firebase-messaging-sw',
      },
    ];
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
          {
            key: 'Content-Security-Policy',
            value: [
              "default-src 'self'",
              `script-src ${scriptSrc}`,
              `style-src ${styleSrc}`,
              `img-src ${imgSrc}`,
              `font-src ${fontSrc}`,
              `connect-src ${connectSrc}`,
              `frame-src ${frameSrc}`,
              "object-src 'none'",
              "base-uri 'self'",
              "form-action 'self'",
              "frame-ancestors 'none'",
            ].join('; '),
          },
        ],
      },
    ];
  },
};

export default config;
