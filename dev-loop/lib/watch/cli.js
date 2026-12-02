import { constants as osConstants, homedir } from 'node:os';
import { InputError } from '../constants.js';
import { OwnerClients } from './pool.js';
import { createReader } from './reader.js';
import { DEFAULT_WATCH_CONFIG, authHeader, loadKey, loadSettings, loadWatchConfig } from './settings.js';
import { acquireLock, assertOutsideRepo } from './store.js';
import { makeScrubber, oneLine } from './text.js';
import { EXIT, watchLoop } from './loop.js';

const USAGE = `usage: pr-watch [--once] [--baseline] [--config watch.json]

Polls the PRs in watch.json through the GitHub gateway and prints only when something changed.
  --once         poll once and exit (exit 0 whether or not there was a change; 3 if the poll failed)
  --baseline     record the current state silently, then keep watching
  --config PATH  the PR list (default: watch.json in the engine folder; none ships, copy watch.example.json)

exit codes: 0 a change was printed, 2 bad configuration, 3 the polls keep failing, 4 re-arm (no change)
settings: PR_WATCH_GATEWAY_URL (required: the gateway's base URL), PR_WATCH_KEY_FILE, PR_WATCH_KEY_HEADER, PR_WATCH_ALLOW_PLAIN_HTTP,
          PR_WATCH_STATE_FILE, PR_WATCH_INTERVAL_SEC, PR_WATCH_MAX_RUNTIME_MIN (see dev-loop/README.md)`;

function parseArgs(argv) {
  const flags = { once: false, baseline: false, config: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--once') flags.once = true;
    else if (arg === '--baseline') flags.baseline = true;
    else if (arg === '--help' || arg === '-h') flags.help = true;
    else if (arg === '--config') {
      if (i + 1 >= argv.length) throw new InputError('--config needs a path');
      flags.config = argv[(i += 1)];
    } else if (arg.startsWith('--config=')) flags.config = arg.slice('--config='.length);
    else throw new InputError(`unknown argument "${arg}"`);
  }
  return flags;
}

// `deps` is what the process gives it; tests replace any of it (`source` skips the gateway altogether). `signals`
// (the process) and `exit` are given only by the real bin: on SIGINT/SIGTERM the gateway session is closed before exiting.
export async function run(argv, deps) {
  const { env, stdout, stderr, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), fetch, home = homedir(), source: given, signals = null, exit = () => {} } = deps;
  let client = null;
  let release = null;
  let scrub = (text) => String(text);
  const handlers = [];
  try {
    const flags = parseArgs(argv);
    if (flags.help) {
      await stdout(`${USAGE}\n`);
      return EXIT.CHANGE;
    }
    const config = loadWatchConfig(flags.config ?? DEFAULT_WATCH_CONFIG);
    const settings = loadSettings(env, home);
    for (const warning of settings.warnings) await stderr(`pr-watch: warning: ${warning}\n`);
    assertOutsideRepo(settings.stateFile);
    release = acquireLock(settings.stateFile);
    let source = given;
    if (!source) {
      const key = loadKey(settings.keyFile);
      scrub = makeScrubber([key]);
      client = new OwnerClients({ base: settings.gatewayBase, auth: authHeader(settings, key), fetch, sleep, secrets: [key] });
      source = createReader({ client });
    }
    for (const name of ['SIGINT', 'SIGTERM']) {
      const handler = () => {
        release?.();
        void Promise.resolve(client?.close()).finally(() => exit(128 + osConstants.signals[name]));
      };
      handlers.push([name, handler]);
      signals?.on(name, handler);
    }
    return await watchLoop({
      config,
      source,
      statePath: settings.stateFile,
      intervalSec: settings.intervalSec,
      maxRuntimeMin: settings.maxRuntimeMin,
      once: flags.once,
      baseline: flags.baseline,
      io: { stdout, stderr },
      now,
      sleep,
      redact: scrub,
    });
  } catch (err) {
    const message = scrub(err?.message ?? err);
    if (err instanceof InputError) {
      await stderr(`pr-watch: ${message}\n`);
      return EXIT.CONFIG;
    }
    await stdout(`pr-watch: ERROR: ${oneLine(message, 400)}\n`);
    return EXIT.FAILURE;
  } finally {
    for (const [name, handler] of handlers) signals?.off(name, handler);
    release?.();
    await client?.close();
  }
}
