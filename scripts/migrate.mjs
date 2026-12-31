import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';

if (fs.existsSync('.env.local')) process.loadEnvFile('.env.local');

if (!process.env.DATABASE_URL) {
  throw new Error('Missing DATABASE_URL environment variable.');
}

const schemaPath = path.resolve(process.cwd(), 'db', 'schema.sql');
const sql = fs.readFileSync(schemaPath, 'utf8');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
});

try {
  await pool.query(sql);
  const { rows } = await pool.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
  );
  console.log('Migration complete. Public tables:', rows.map((r) => r.tablename));
} finally {
  await pool.end();
}
