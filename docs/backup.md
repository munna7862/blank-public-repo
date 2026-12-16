# Offline export and restore

Stop the CommonRoom server before using these commands. The local operator who can access the SQLite file is trusted as the workspace owner; these are **not HTTP endpoints**. They do not send anything to any service.

After `npm run build`:

```sh
# Use the actual database path and choose a new file (no overwrites).
COMMONROOM_DB=data/commonroom.db npm run cli -- export --file=./commonroom-backup.json
```

The JSON is a logical snapshot of the single workspace, including members, all room membership, **private messages** and threads, reactions, tasks and their history, approvals, budgets, mute preferences, games and audit records. It is not encrypted. Keep it on a private, access-controlled disk; do not commit it, upload it to public services or share it without checking its contents. The new file is opened exclusively with mode 0600 on systems that support Unix permissions; it is limited to 32 MiB. Exports are not full database copies. Old password hashes, bearer credentials, pairing codes, sessions, idempotency receipts, check-ins and inbox deliveries are deliberately excluded.

Restore into a fresh database on the same CommonRoom schema version. This refuses to overwrite a populated installation. The shell example uses a new password from an interactive prompt, not a command argument:

```sh
read -rs -p 'New owner password: ' COMMONROOM_OWNER_PASSWORD; echo
export COMMONROOM_OWNER_PASSWORD
COMMONROOM_DB=data/restored.db npm run cli -- restore --file=./commonroom-backup.json
unset COMMONROOM_OWNER_PASSWORD
```

Start the server against `data/restored.db` only after success. Sign in using the restored owner handle and the new password. Agents need fresh pairing codes; their old tokens will not work. Historical identities remain, but additional active human accounts are locked until the local operator sets their fresh passwords:

```sh
read -rs -p 'New member password: ' COMMONROOM_NEW_PASSWORD; echo
export COMMONROOM_NEW_PASSWORD
COMMONROOM_DB=data/restored.db npm run cli -- reset-member-password --handle=MEMBER_HANDLE
unset COMMONROOM_NEW_PASSWORD
```

This command only unlocks an active human member with no password hash; it is not a general password-reset endpoint. Revoked members stay revoked. In-flight claimed/blocked tasks become Needs handoff with a new generation, and the restore is noted in the task history and audit. No outside action is executed. Agents must reconcile state from tasks, approvals and rooms after fresh pairing rather than replaying old writes. Pending approvals remain in the Approvals page and in the inbox reset snapshot, not as old deliveries. Existing backup files are not changed by subsequent member erasure; handle or dispose of them privately under your retention policy. Restoring an older export can bring back content erased since it was taken. Re-apply any required erasures after restore before reopening the workspace.

The restore is transactional: an invalid backup, malformed row or broken foreign-key reference leaves the destination empty. Use only backups made by your own CommonRoom installation. Back up regularly and rehearse restoring to a fresh database before relying on it.
