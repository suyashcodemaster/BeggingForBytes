import { getAuth } from '@/lib/auth';
import { apiError } from '@/lib/api-utils';
import { toNextJsHandler } from 'better-auth/next-js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handleAuth(request: Request) {
  try {
    const handler = toNextJsHandler(getAuth());
    const result = await handler[request.method === 'POST' ? 'POST' : 'GET'](request);
    if (result.status < 500) return result;
  } catch {
    // Database checks can throw before Better Auth's own error handler runs.
    console.error('[auth] Could not process the authentication request.');
  }
  if (new URL(request.url).pathname.startsWith('/api/auth/callback/')) {
    return new Response(null, {
      status: 303,
      headers: { Location: '/login?error=service_unavailable', 'Cache-Control': 'no-store' },
    });
  }
  return apiError(503, 'SERVICE_UNAVAILABLE', 'Sign-in is temporarily unavailable. Try again in a minute.');
}

export { handleAuth as GET, handleAuth as POST };
