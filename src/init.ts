/** Defaults for `commonroom init`. Every default must pass the same validation as user input. */
export function initDefaults(flags: Record<string, string | undefined>) {
  return {
    workspaceName: flags.workspace || 'My crew',
    ownerHandle: flags.handle || 'admin',
    ownerName: flags.name || 'Admin',
  };
}
