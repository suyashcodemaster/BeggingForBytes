// Preloaded only into the local integration server. Never intercept production requests.
import assert from 'node:assert/strict';
import { S3Client } from '@aws-sdk/client-s3';

const options = new URL(process.env.DATABASE_URL).searchParams.get('options');
assert.match(options, /^-csearch_path=bfb_test_[0-9a-f]{32}$/);
const client = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});
let failed = false;
client.middlewareStack.add((next, context) => args => {
  if (!failed && context.commandName === 'DeleteObjectCommand' &&
      args.input.Key.startsWith('transfers/test_p4_')) {
    failed = true;
    throw new Error('Simulated storage outage');
  }
  return next(args);
}, {step: 'initialize', name: 'simulateDeletionFailure'});
globalThis.__bfbR2Client = client;
