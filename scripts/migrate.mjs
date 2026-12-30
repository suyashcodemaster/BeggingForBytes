import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

loadEnvFile(path.resolve(process.cwd(), '.env.local'));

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
