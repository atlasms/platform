// The first administrator (#711), run once from inside IAM's pod:
//
//   kubectl -n atlas exec -i deploy/iam -- node apps/iam/src/bootstrap-admin.ts <username> <home-channel>
//
// The password is read from stdin, so it is in neither the shell history nor the process list:
//
//   read -rs PASSWORD && printf '%s' "$PASSWORD" | kubectl -n atlas exec -i deploy/iam -- \
//     node apps/iam/src/bootstrap-admin.ts admin ch1
//
// No account ships with Atlas, and creating one through the API takes an administrator — so the
// first is made here, with the pod's own database credentials, and refused once one exists
// (`IamAdmin.bootstrapAdministrator`). It writes the events and the audit any account creation
// writes; the running IAM's relay publishes them. Exit status 0 on success, 1 with a reason on any
// refusal.

import { openPool } from '@atlas/data-pg';
import { IamAdmin, IamService, KeyRing, pgIamStore } from './index.ts';

// An operator reads this command's output; a library's deprecation notice there is noise.
process.noDeprecation = true;

const [username, channelId] = process.argv.slice(2);
if (!username || !channelId) {
  console.error('usage: bootstrap-admin.ts <username> <home-channel>   (the password on stdin)');
  process.exit(1);
}

let input = '';
for await (const chunk of process.stdin) input += String(chunk);
// One trailing newline is the terminal's, not the password's (`echo` adds one; `printf '%s'` not).
const password = input.replace(/\r?\n$/, '');

// The pod's environment: ATLAS_PG_URL names the server, PGUSER / PGPASSWORD authenticate (#712).
const connectionString = process.env['ATLAS_PG_URL'];
if (!connectionString) {
  console.error('ATLAS_PG_URL is not set: run this inside the IAM pod (kubectl exec deploy/iam)');
  process.exit(1);
}
const pool = openPool({ connectionString, schema: process.env['ATLAS_PG_SCHEMA'] ?? 'iam' });

try {
  const store = pgIamStore(pool);
  // A ring of its own: this process signs nothing, but the service is built with one.
  const service = new IamService({ keyRing: await KeyRing.create(), store });
  const admin = new IamAdmin({ service, store });
  const user = await admin.bootstrapAdministrator({ username, password, channelId });
  console.log(
    `created administrator ${user.username} (${user.id}), home channel ${channelId}. ` +
      'Sign in to Studio and create a named account for each person.',
  );
} catch (err) {
  console.error(`refused: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
