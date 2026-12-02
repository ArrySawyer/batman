import { readFileSync } from 'node:fs';
import { InputError } from './constants.js';
import { DEFAULT_CONFIG_PATH, loadConfig } from './config.js';
import { decide } from './decide.js';
import { pendingFeedback } from './feedback.js';
import { applyDecisions, trackerSnapshots } from './local.js';
import { parseState, serializeState } from './state.js';
import { plan } from './plan.js';
import { parseVerdict } from './verdict.js';

const USAGE = `usage: dev-loop <command> [file|-] [--config path]

  next [snapshot.json]            decide the next step for one ticket
  plan [tickets.json]             decide every ticket and pick what to dispatch now
  feedback [feedback.json]        list the people's PR comments no agent has answered yet
  verdict [review.md]             parse a code-review verdict into JSON
  local snapshot <feature-dir>    read a feature's tickets and loop state (.scratch/<feature>/) into snapshots
  local apply <feature-dir> [plan.json]
                                  write a plan's statuses and state.json files back to the feature folder
  state parse [state.json]        read a PR ticket's state.json: the state with its defaults, or null
  state render [state.json]       write a PR ticket's state.json (schemaVersion included)
  config                          print the resolved config

Input is read from the file, or stdin when the file is omitted or "-".`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') flags.help = true;
    else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      else {
        if (i + 1 >= argv.length) throw new InputError(`${arg} needs a value`);
        flags[arg.slice(2)] = argv[(i += 1)];
      }
    } else positional.push(arg);
  }
  return { positional, flags };
}

function readInput(file, io) {
  if (!file || file === '-') return io.stdin();
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    throw new InputError(`cannot read ${file}: ${err.message}`);
  }
}

function readJson(file, io) {
  const text = readInput(file, io);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new InputError(`input is not valid JSON: ${err.message}`);
  }
}

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function run(argv, io) {
  try {
    const { positional, flags } = parseArgs(argv);
    const [command, ...rest] = positional;
    if (flags.help || !command) {
      io.stdout(`${USAGE}\n`);
      return flags.help ? 0 : 2;
    }
    const config = () => loadConfig(flags.config ?? io.env?.DEV_LOOP_CONFIG ?? DEFAULT_CONFIG_PATH);
    switch (command) {
      case 'next':
        io.stdout(json(decide(readJson(rest[0], io), config())));
        return 0;
      case 'plan':
        io.stdout(json(plan(readJson(rest[0], io), config())));
        return 0;
      case 'feedback':
        io.stdout(json(pendingFeedback(readJson(rest[0], io), config())));
        return 0;
      case 'verdict': {
        const review = parseVerdict(readInput(rest[0], io));
        io.stdout(json(review));
        return review.verdict === 'INVALID' ? 1 : 0;
      }
      case 'config':
        io.stdout(json(config()));
        return 0;
      case 'state': {
        const [sub, file] = rest;
        if (sub === 'parse') {
          io.stdout(json(parseState(readJson(file, io))));
          return 0;
        }
        if (sub === 'render') {
          io.stdout(json(serializeState(parseState(readJson(file, io)) ?? undefined)));
          return 0;
        }
        throw new InputError('state needs parse or render');
      }
      case 'local': {
        const [sub, dir, file] = rest;
        if (sub !== 'snapshot' && sub !== 'apply') throw new InputError('local needs snapshot <feature-dir> or apply <feature-dir> <plan.json>');
        if (!dir) throw new InputError(`local ${sub} needs a feature folder`);
        if (sub === 'snapshot') {
          io.stdout(json({ tickets: trackerSnapshots(dir) }));
          return 0;
        }
        if (sub === 'apply') {
          io.stdout(json({ changes: applyDecisions(dir, readJson(file, io)) }));
          return 0;
        }
        throw new InputError('local needs snapshot <feature-dir> or apply <feature-dir> <plan.json>');
      }
      default:
        throw new InputError(`unknown command "${command}"`);
    }
  } catch (err) {
    if (!(err instanceof InputError)) throw err;
    io.stderr(json({ error: err.message }));
    return 2;
  }
}
