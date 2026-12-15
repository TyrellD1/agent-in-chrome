// Entry point for the `aic` binary.

import { runNativeHost } from './host.js';
import { runMcpServer } from './mcp.js';
import { parseArgs, runCli, UsageError } from './cli.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // Chromium starts the host with the extension origin as the first argument.
  if (argv[0] === 'native-host' || argv[0]?.startsWith('chrome-extension://')) {
    await runNativeHost();
    return;
  }
  if (argv[0] === 'mcp') {
    const { flags } = parseArgs(argv.slice(1));
    await runMcpServer({
      session: typeof flags.session === 'string' ? flags.session : undefined,
      browser: typeof flags.browser === 'string' ? flags.browser : undefined,
      resume: flags.resume === true ? true : undefined,
      color: typeof flags.color === 'string' ? flags.color : undefined,
      placement: flags.placement === 'tab' || flags.placement === 'window' ? flags.placement : undefined,
      closeTabsOnExit: flags['close-tabs'] === true ? true : undefined,
    });
    return;
  }
  try {
    process.exitCode = await runCli(argv);
  } catch (error: any) {
    console.error(error instanceof UsageError ? `Usage: ${error.message}` : `Error: ${error?.message ?? error}`);
    process.exitCode = 2;
  }
}

void main();
