#!/usr/bin/env node
import { main } from './cli';

process.exitCode = await main(process.argv.slice(2));
// Exit once stdout and stderr have flushed (a pipe can truncate on an early exit); native handles can keep the loop alive.
process.stdout.write('', () => process.stderr.write('', () => process.exit(process.exitCode)));
