#!/usr/bin/env node
// 演练台入口：启动两台现场模拟器并走完 case.json 的完整借还剧本。
// 用法：node scripts/drill.mjs [--state DIR] [--fresh]
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { runDrill, renderDrillReport } from '../src/drill.mjs';

const args = process.argv.slice(2);
const stateArg = args.find((a) => a.startsWith('--state='))?.split('=')[1]
  ?? (args[args.indexOf('--state') + 1] && !args[args.indexOf('--state') + 1]?.startsWith('--')
    ? args[args.indexOf('--state') + 1]
    : null);
const fresh = args.includes('--fresh');
const stateDir = stateArg ?? join(process.cwd(), '.ledger', 'drill');
if (fresh) await rm(stateDir, { recursive: true, force: true });

const report = await runDrill({ stateDir, keepState: true });
process.stdout.write(renderDrillReport(report) + '\n');
process.stdout.write(`\n报告与台账状态：${stateDir}\n`);
