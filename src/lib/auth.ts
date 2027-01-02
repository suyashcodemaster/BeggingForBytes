import { betterAuth } from 'better-auth';
import { nextCookies } from 'better-auth/next-js';
import { logAuthEvent } from './auth-errors';
import { getPool } from './db';

function buildTrustedOrigins(): string[] {
  const origins = new Set<string>(process.env.VERCEL ? [] : ['http://localhost:3000']);
  if (process.env.BETTER_AUTH_URL) {
    origins.add(process.env.BETTER_AUTH_URL.replace(/\/$/, ''));
  }
  if (process.env.NEXT_PUBLIC_APP_URL) {
    origins.add(process.env.NEXT_PUBLIC_APP_URL.replace(/\/$/, ''));
  }
  if (process.env.VERCEL_URL) {
    origins.add(`https://${process.env.VERCEL_URL}`);
  }
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    origins.add(`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`);
  }
  return Array.from(origins);
}

const baseURL =
  process.env.BETTER_AUTH_URL ||
  (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : 'http://localhost:3000');

function createAuth() {
  const socialProviders: {
    github: { clientId: string; clientSecret: string };
    google?: { clientId: string; clientSecret: string };
  } = {
    github: {
      clientId: process.env.GITHUB_CLIENT_ID || '',
      clientSecret: process.env.GITHUB_CLIENT_SECRET || '',
    },
  };

  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    socialProviders.google = {
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    };
  }

  return betterAuth({
    appName: 'BeggingForBytes',
    logger: { level: 'warn', log: logAuthEvent },
    baseURL,
    secret: process.env.BETTER_AUTH_SECRET,
    database: getPool(),
    trustedOrigins: buildTrustedOrigins(),
    emailAndPassword: {
      enabled: false,
    },
    socialProviders,
    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24, // refresh daily
    },
    onAPIError: {
      errorURL: '/login',
    },
    plugins: [nextCookies()],
  });
}

type AuthInstance = ReturnType<typeof createAuth>;

declare global {
  var __bfbAuth: AuthInstance | undefined;
}

export function getAuth(): AuthInstance {
  if (!globalThis.__bfbAuth) {
    globalThis.__bfbAuth = createAuth();
  }
  return globalThis.__bfbAuth;
}

export type AuthSession = AuthInstance['$Infer']['Session'];
