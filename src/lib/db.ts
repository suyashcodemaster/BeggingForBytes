import { Pool, type PoolClient } from 'pg';

declare global {
  var __bfbPgPool: Pool | undefined;
}

function createPool(): Pool {
  let connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is not configured.');
  }

  // Keep pg 8's certificate and hostname checks when the 'require' alias changes.
  const url = URL.parse(connectionString);
  if (url?.searchParams.get('sslmode') === 'require' && url.searchParams.get('uselibpqcompat') !== 'true') {
    url.searchParams.set('sslmode', 'verify-full');
    connectionString = url.href;
  }
  const pool = new Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  pool.on('error', () => console.warn('An idle database connection closed.'));
  return pool;
}

export function getPool(): Pool {
  if (!globalThis.__bfbPgPool) {
    globalThis.__bfbPgPool = createPool();
  }
  return globalThis.__bfbPgPool;
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
