import { headers } from 'next/headers';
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

export async function requireSession(): Promise<
  { session: AuthSession; response?: never } | { session?: never; response: NextResponse }
> {
  const session = await getAuth().api.getSession({
    headers: await headers(),
  });
  if (!session) {
    return {
      response: apiError(401, 'UNAUTHORIZED', 'Authentication required.'),
    };
  }
  return { session };
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}
