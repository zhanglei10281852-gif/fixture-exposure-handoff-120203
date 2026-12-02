import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('./', import.meta.url));
const ledgerEntry = fileURLToPath(new URL('./ledger.mjs', import.meta.url));
const simEntry = fileURLToPath(new URL('./field-sim.mjs', import.meta.url));
const thermalConfig = fileURLToPath(new URL('./inputs/station-a.json', import.meta.url));
const counterConfig = fileURLToPath(new URL('./inputs/station-b.json', import.meta.url));

async function startSim(config, stateFile, children) {
  const child = spawn(process.execPath, [simEntry, config, stateFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, 'line');
  return JSON.parse(line).url;
}

function cli(args, stateDir) {
  return spawnSync(process.execPath, [ledgerEntry, ...args, '--state', stateDir], {
    cwd: repo, encoding: 'utf8', timeout: 30000,
  });
}

async function stop(children) {
  await Promise.all(children.map((child) => {
    if (child.exitCode !== null) return Promise.resolve();
    const down = once(child, 'exit');
    child.kill('SIGTERM');
    return down;
  }));
}

test('CLI 可独立办理全流程：init/预约/复核/跨代 recover/回证/资格闸口/清单', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-cli-'));
  const children = [];
  t.after(async () => {
    await stop(children);
    await rm(dir, { recursive: true, force: true });
  });
  const thermalUrl = await startSim(thermalConfig, join(dir, 'thermal-sim.json'), children);
  const counterUrl = await startSim(counterConfig, join(dir, 'counter-sim.json'), children);
  const stateDir = join(dir, 'ledger');

  let run = cli(['init', '--json', '--thermal-url', thermalUrl, '--counter-url', counterUrl], stateDir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).ok, true);

  run = cli(['reserve', '--json', '--order', 'display', '--box', 'A', '--at', '9'], stateDir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).ticket.id, 'T-display-A-1');

  run = cli(['eligibility', '--json', '--box', 'A', '--grade', 'ordinary'], stateDir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).verdict, 'eligible');

  run = cli(['review', 'schedule', '--json', '--box', 'A', '--command-id', 'bench-proof'], stateDir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).review.commandId, 'bench-proof');

  // 温区网关换代
  const reboot = await fetch(thermalUrl + '/panel/reboot', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
  assert.equal(reboot.status, 200);
  assert.equal((await reboot.json()).boot, 2);

  // 接班人是全新进程：recover 能认出未结束复核并重建游标
  run = cli(['recover', '--json'], stateDir);
  assert.equal(run.status, 0, run.stderr);
  const recovered = JSON.parse(run.stdout);
  assert.ok(recovered.unfinishedReviews.some((r) => r.commandId === 'bench-proof'));

  // 现场工位确认回证（新 boot seq1）
  const report = await fetch(thermalUrl + '/panel/report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: 'read-12', command: 'bench-proof' }),
  });
  assert.equal(report.status, 201, await report.text());

  run = cli(['sync', '--json', '--device', 'thermal'], stateDir);
  assert.equal(run.status, 0, run.stderr);
  const syncResult = JSON.parse(run.stdout);
  assert.ok(syncResult.thermal.receipts.some((r) => r.type === 'review-confirmed'));

  run = cli(['eligibility', '--json', '--box', 'A', '--grade', 'durable'], stateDir);
  assert.equal(run.status, 0, run.stderr);
  const durable = JSON.parse(run.stdout);
  assert.equal(durable.verdict, 'eligible');
  assert.equal(durable.exposure.cold.min, 2);
  assert.equal(durable.exposure.cold.max, 2);

  // 只有普通资格的 B 不能开始耐久：CLI 以业务错误退出
  run = cli(['loan', '--json', '--box', 'B', '--order', 'endurance', '--at', '20'], stateDir);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /QUALIFICATION_NOT_ESTABLISHED/);

  // 清单视图按原字段展示上一轮 A/null 与当前状态
  run = cli(['list', '--trip', 'show-1'], stateDir);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /show-1/);
  assert.match(run.stdout, /loadedProof/);

  run = cli(['plan'], stateDir);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /承诺状态/);
  assert.match(run.stdout, /review-proof-late|复核回证迟到/);

  // help 可用
  run = cli(['help'], stateDir);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /reserve/);
});
