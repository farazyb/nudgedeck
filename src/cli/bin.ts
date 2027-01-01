#!/usr/bin/env node
/*
 * The installed command. It checks Node before loading anything else, so an old one gets a
 * sentence and not a stack trace. Keep this file to syntax an old Node can read.
 */
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  process.stderr.write(`NudgeDeck needs Node.js 22.13 or newer. This is ${process.versions.node}.\n`);
  process.exit(1);
}
const emit = process.emitWarning.bind(process) as (...args: unknown[]) => void;
// SQLite is still marked experimental in Node 22; the warning would only alarm.
process.emitWarning = ((...args: unknown[]) => {
  const type = typeof args[1] === 'string' ? args[1] : (args[1] as { type?: string } | undefined)?.type;
  if (type !== 'ExperimentalWarning') emit(...args);
}) as typeof process.emitWarning;
await import('./main.ts');
