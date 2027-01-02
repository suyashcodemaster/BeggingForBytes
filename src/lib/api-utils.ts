import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { NextResponse } from 'next/server';
import { getAuth, type AuthSession } from '@/lib/auth';

export interface ApiErrorBody {
  error: string;
  message: string;
  details?: Record<string, unknown>;
}

export function apiError(
  status: number,
  error: string,
  message: string,
  details?: Record<string, unknown>,
  extraHeaders?: Record<string, string>
) {
  const body: ApiErrorBody = details ? { error, message, details } : { error, message };
  return NextResponse.json(body, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      ...extraHeaders,
    },
  });
}

// A failed lookup must never grant access or be mistaken for a signed-out session.
async function readSession(requestHeaders: Headers) {
  try {
    return await getAuth().api.getSession({ headers: requestHeaders });
  } catch {
    console.error('[auth] Session lookup failed.');
    return undefined;
  }
}

export async function requirePageSession() {
  const session = await readSession(await headers());
  if (session === undefined) redirect('/login?error=service_unavailable');
  if (!session) redirect('/login');
}

export async function requireSession(): Promise<
  { session: AuthSession; response?: never } | { session?: never; response: NextResponse }
> {
  const h = await headers();
  if (
    h.get('sec-fetch-site') === 'cross-site' ||
    (h.has('origin') &&
      ![process.env.BETTER_AUTH_URL, process.env.NEXT_PUBLIC_APP_URL].some(
        (url) => url && new URL(url).origin === h.get('origin')
      ))
  ) {
    return { response: apiError(403, 'INVALID_ORIGIN', 'Open this app directly to manage transfers.') };
  }
  const session = await readSession(h);
  if (session === undefined) {
    return { response: apiError(503, 'SERVICE_UNAVAILABLE', 'Session check failed. Try again in a minute.') };
  }
  if (!session) {
    return {
      response: apiError(401, 'UNAUTHORIZED', 'Authentication required.'),
    };
  }
  return { session };
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return null;
    const reader = request.body?.getReader();
    if (!reader) return null;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let body = '';
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > 16384) {
        await reader.cancel();
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
    const parsed = JSON.parse(body + decoder.decode());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}
