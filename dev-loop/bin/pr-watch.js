#!/usr/bin/env node
import { run } from '../lib/watch/cli.js';

// Resolves once the text has been handed to the OS, so the watcher saves its state only after the news is out.
const write = (stream) => (text) =>
  new Promise((resolve, reject) => {
    stream.write(text, (err) => (err ? reject(err) : resolve()));
  });

// Warnings are not worth failing over: a closed stderr is ignored.
process.stderr.on('error', () => {});

process.exitCode = await run(process.argv.slice(2), {
  env: process.env,
  stdout: write(process.stdout),
  stderr: (text) => process.stderr.write(text),
  signals: process,
  exit: process.exit,
});
