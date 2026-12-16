import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { buildApp } from './app.js';
import { readBackupFile, writeBackupFile } from './backup/file.js';
import { exportWorkspace, restoreWorkspace, unlockRestoredMember } from './backup/service.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { hasHiddenChars } from './domain/validate.js';
import { initDefaults } from './init.js';

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const config = loadConfig();
  const db = openDb(config.dbPath);
  try {
    const flags = Object.fromEntries(
      args.map((a) => a.replace(/^--/, '').split('=')).map(([k, ...rest]) => [k, rest.join('=')]),
    );
    if (command === 'export') {
      if (!flags.file) throw new Error('Specify --file=PATH (a new private backup file).');
      writeBackupFile(flags.file, exportWorkspace(db));
      console.log(
        'Workspace exported. Keep the file private: it contains conversation and task history.',
      );
      return;
    }
    if (command === 'restore' || command === 'reset-member-password') {
      const passwordName =
        command === 'restore' ? 'COMMONROOM_OWNER_PASSWORD' : 'COMMONROOM_NEW_PASSWORD';
      const password = process.env[passwordName] ?? '';
      if (!password)
        throw new Error(
          `Set ${passwordName} to the new password using your local shell; do not put it in the command arguments.`,
        );
      if (command === 'restore') {
        if (!flags.file)
          throw new Error('Specify --file=PATH and point COMMONROOM_DB at an empty install.');
        const { ownerHandle } = restoreWorkspace(db, readBackupFile(flags.file), password);
        console.log(
          `Workspace restored. Sign in as "${ownerHandle}"; agents need fresh pairing and other humans need reset-member-password.`,
        );
      } else {
        if (!flags.handle)
          throw new Error('Specify --handle=HANDLE for a locked restored human member.');
        unlockRestoredMember(db, flags.handle, password);
        console.log('Restored member unlocked with the new password.');
      }
      return;
    }
    if (command === 'init') {
      const has = db.prepare('SELECT 1 FROM workspaces LIMIT 1').get();
      if (has) {
        console.log('A workspace already exists. Nothing to do.');
        return;
      }
      let password = process.env.COMMONROOM_OWNER_PASSWORD ?? '';
      if (!password) {
        const rl = createInterface({ input: stdin, output: stdout });
        password = await rl.question('Owner password (10+ characters): ');
        rl.close();
      }
      const app = await buildApp({ db });
      try {
        const { workspaceId } = app.services.auth.initWorkspace({
          ...initDefaults(flags),
          password,
        });
        console.log(
          `Workspace ${workspaceId} created. Sign in as "${initDefaults(flags).ownerHandle}".`,
        );
      } finally {
        await app.close();
      }
      return;
    }
    console.log(
      'Usage: commonroom init --workspace=NAME --handle=HANDLE --name=NAME | export --file=PATH | restore --file=PATH | reset-member-password --handle=HANDLE',
    );
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

try {
  await main();
} catch (error) {
  // A CLI error should be actionable, not a stack trace. Render one bounded line only.
  const message = error instanceof Error ? error.message : 'Unexpected error.';
  console.error(
    `CommonRoom: ${Array.from(message, (ch) => (hasHiddenChars(ch) ? ' ' : ch))
      .join('')
      .slice(0, 400)}`,
  );
  process.exitCode = 1;
}
