#!/usr/bin/env node
/** 与 workday start 共用后台自检入口。 */
import { runWorkday } from './workday.mjs';

runWorkday(['start', '--check', ...process.argv.slice(2)]).catch(error => {
  console.error(error.message);
  process.exitCode = 2;
});
