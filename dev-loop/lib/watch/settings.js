// Everything the watcher is configured with: the PR list (watch.json), the gateway and timing (environment) and the key
// file. The key is read here and nowhere else, and only from the one file named by PR_WATCH_KEY_FILE (or its default).
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError } from '../constants.js';
import { DEFAULT_MARKER } from '../config.js';

const ENGINE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// No watch.json ships: copy watch.example.json, set agentAccounts and the PR list, and pass it with --config.
export const DEFAULT_WATCH_CONFIG = join(ENGINE_DIR, 'watch.json');
export const EXAMPLE_WATCH_CONFIG = join(ENGINE_DIR, 'watch.example.json');
const PR_REF = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;
export const MIN_INTERVAL_SEC = 60;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
// The Lima VM's name for its host: the gateway runs there, so plain http to it never leaves the VM-to-host link.
const LIMA_HOST = 'host.lima.internal';
// An endpoint path from the era of one gateway URL: `/mcp` or `/mcp/<owner>`. It is dropped, the watcher adds its own.
const ENDPOINT_PATH = /\/mcp(?:\/.*)?$/;

export function parseRef(text) {
  const m = PR_REF.exec(String(text).trim());
  if (!m) throw new InputError(`"${text}" is not a PR reference like owner/repo#123`);
  // The owner becomes a URL path segment, where "." and ".." would be resolved away.
  if (/^\.+$/.test(m[1])) throw new InputError(`"${text}" has an invalid owner`);
  return { owner: m[1], repo: m[2], number: Number(m[3]), key: `${m[1]}/${m[2]}#${Number(m[3])}` };
}

function names(value, name, fallback) {
  const list = value ?? fallback;
  if (!Array.isArray(list) || list.some((v) => typeof v !== 'string' || v.trim() === '')) throw new InputError(`${name} must be a list of non-empty strings`);
  return list.map((v) => v.trim());
}

export function loadWatchConfig(path = DEFAULT_WATCH_CONFIG) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new InputError(`cannot read watch config ${path}: ${err.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InputError(`watch config ${path} must be an object`);
  const refs = names(raw.prs, 'watch config "prs"', []).map(parseRef);
  if (refs.length === 0) throw new InputError('watch config "prs" lists no PRs');
  const flips = raw.ignoreMergeableFlips ?? [];
  if (!Array.isArray(flips) || flips.some((f) => !Array.isArray(f) || f.length !== 2 || f.some((s) => typeof s !== 'string'))) {
    throw new InputError('watch config "ignoreMergeableFlips" must be a list of [stateA, stateB] pairs');
  }
  // Required: with none listed an agent's marked comment would count as a person's.
  const agentAccounts = names(raw.agentAccounts, 'watch config "agentAccounts"', []);
  if (agentAccounts.length === 0) throw new InputError('watch config "agentAccounts" must list the GitHub account(s) the agents act as');
  const marker = raw.agentMarker ?? DEFAULT_MARKER;
  if (typeof marker !== 'string' || marker.trim() === '') throw new InputError('watch config "agentMarker" must be a non-empty string');
  return {
    refs: [...new Map(refs.map((r) => [r.key, r])).values()],
    ignoreAuthors: names(raw.ignoreAuthors, 'watch config "ignoreAuthors"', []),
    agentAccounts,
    agentMarker: marker.trim(),
    ignoreMergeableFlips: flips.map(([a, b]) => [a.toLowerCase(), b.toLowerCase()]),
  };
}

function integer(env, name, fallback, min) {
  if (env[name] === undefined || env[name] === '') return fallback;
  const n = Number(env[name]);
  if (!Number.isInteger(n) || n < min) throw new InputError(`${name} must be a whole number of at least ${min}`);
  return n;
}

// `env` is process.env (or a stand-in); `home` is the user's home directory.
export function loadSettings(env, home) {
  const url = env.PR_WATCH_GATEWAY_URL;
  if (!url) throw new InputError("PR_WATCH_GATEWAY_URL is not set: it must be the gateway's base URL, like http://host.lima.internal:8770");
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new InputError('PR_WATCH_GATEWAY_URL is not a valid URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new InputError('PR_WATCH_GATEWAY_URL must be an http or https URL');
  if (parsed.username || parsed.password) throw new InputError('PR_WATCH_GATEWAY_URL must not contain credentials: the key goes in the key file');
  if (parsed.search || parsed.hash) throw new InputError('PR_WATCH_GATEWAY_URL must not contain a query or fragment');

  // The key is a request header, so over plain http beyond this machine it would cross the network in the clear.
  const warnings = [];
  if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    const link = parsed.hostname === LIMA_HOST ? ' (on the Lima VM\'s link to its host, not the internet)' : '';
    const message = `PR_WATCH_GATEWAY_URL is plain http to ${parsed.host}: the gateway key would travel unencrypted${link}`;
    if (env.PR_WATCH_ALLOW_PLAIN_HTTP !== '1') throw new InputError(`${message}. Use https, or set PR_WATCH_ALLOW_PLAIN_HTTP=1 to accept that.`);
    warnings.push(`${message} (accepted by PR_WATCH_ALLOW_PLAIN_HTTP=1)`);
  }

  return {
    gatewayBase: `${parsed.origin}${parsed.pathname.replace(ENDPOINT_PATH, '').replace(/\/+$/, '')}`,
    headerName: env.PR_WATCH_KEY_HEADER || 'Authorization',
    keyFile: env.PR_WATCH_KEY_FILE || join(home, '.config', 'pr-watch', 'gateway-key'),
    stateFile: env.PR_WATCH_STATE_FILE || join(home, '.local', 'state', 'pr-watch', 'state.json'),
    intervalSec: integer(env, 'PR_WATCH_INTERVAL_SEC', 300, MIN_INTERVAL_SEC),
    maxRuntimeMin: integer(env, 'PR_WATCH_MAX_RUNTIME_MIN', 110, 1),
    warnings,
  };
}

// The key, from a file only the owner may touch. Nothing about its content goes into a message.
export function loadKey(path, setting = 'PR_WATCH_KEY_FILE') {
  let info;
  try {
    info = statSync(path);
  } catch {
    throw new InputError(`the gateway key file ${path} is missing: put the key there, or point ${setting} at it`);
  }
  if (!info.isFile()) throw new InputError(`the gateway key file ${path} is not a regular file`);
  if ((info.mode & 0o077) !== 0) {
    throw new InputError(`refusing to read the gateway key file ${path}: mode ${(info.mode & 0o777).toString(8).padStart(4, '0')} is looser than 0600 (run: chmod 600 ${path})`);
  }
  const key = readFileSync(path, 'utf8').trim();
  if (key === '') throw new InputError(`the gateway key file ${path} is empty`);
  if (!/^[\x21-\x7e]+$/.test(key)) throw new InputError(`the gateway key file ${path} must hold the key alone, on one line, in printable ASCII`);
  return key;
}

// `Authorization` carries `Bearer <key>`; any other header name carries the bare key.
export function authHeader(settings, key) {
  const bearer = settings.headerName.toLowerCase() === 'authorization';
  return { name: settings.headerName, value: bearer ? `Bearer ${key}` : key };
}
