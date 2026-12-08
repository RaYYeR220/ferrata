#!/usr/bin/env node
import { main } from './cli';

process.exitCode = await main(process.argv.slice(2));
// Native handles (the store, a model client) can keep the loop alive; the command is done.
process.exit(process.exitCode);
