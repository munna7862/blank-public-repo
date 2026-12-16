import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { AuthService } from './auth/service.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const config = loadConfig();
  const db = openDb(config.dbPath);
  const flags = Object.fromEntries(
    args.map((a) => a.replace(/^--/, '').split('=')).map(([k, ...rest]) => [k, rest.join('=')]),
  );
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
    const auth = new AuthService(db, () => new Date());
    const { workspaceId } = auth.initWorkspace({
      workspaceName: flags.workspace || 'My crew',
      ownerHandle: flags.handle || 'owner',
      ownerName: flags.name || 'Owner',
      password,
    });
    console.log(`Workspace ${workspaceId} created. Sign in as "${flags.handle || 'owner'}".`);
    return;
  }
  console.log('Usage: commonroom init --workspace=NAME --handle=HANDLE --name=NAME');
  process.exitCode = 1;
}

await main();
