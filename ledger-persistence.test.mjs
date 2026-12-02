import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LedgerApp } from './src/engine.mjs';

const simEntry = fileURLToPath(new URL('./field-sim.mjs', import.meta.url));
const counterConfig = fileURLToPath(new URL('./inputs/station-b.json', import.meta.url));

async function startCounter(stateFile) {
  const child = spawn(process.execPath, [simEntry, counterConfig, stateFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', () => {});
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, 'line');
  lines.close();
  return { child, url: JSON.parse(line).url };
}

async function killChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit').catch(() => {});
  child.kill('SIGKILL');
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
}

test('借还窗口跨进程仍握着上一轮备装签收；接班人台账与新台账都能连上核对', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-persist-'));
  const simState = join(dir, 'counter-state.json');
  const ledgerDir = join(dir, 'ledger');
  const freshLedgerDir = join(dir, 'ledger-fresh');
  const sims = [];
  try {
    // —— 上一轮：台账办理 B 备装，面板投放 staging-B 回证 ——
    const first = await startCounter(simState);
    sims.push(first.child);
    const app = await LedgerApp.create({ stateDir: ledgerDir, counterUrl: first.url });
    await app.reserve({ orderId: 'display', box: 'B', at: 9, id: 'T-D-B-PREV' });
    await app.vehicleAsksList('display', { at: 15 });
    await app.handover({ kind: 'stage', box: 'B', trip: 'show-1', orderId: 'display', at: 15, commandId: 'stage-B-prev' });
    const panel = await app.device('counter').panelReport({ key: 'read-12', command: 'stage-B-prev' });
    assert.equal(panel.status, 201);
    const sync1 = await app.sync(['counter']);
    assert.equal(sync1.counter.ingested, 1);
    assert.equal(app.trip('show-1').furthestStep, 'staged');
    assert.equal(app.state.boxes.B.status, 'staged');

    // —— 设备进程结束并用同一状态文件重启：窗口仍握着上一轮签收与命令阶段 ——
    await killChild(first.child);
    const restarted = await startCounter(simState);
    sims.push(restarted.child);
    const commands = await (await fetch(restarted.url + '/commands')).json();
    assert.equal(commands.records[0].id, 'stage-B-prev');
    assert.equal(commands.records[0].phase, 'observed');
    assert.equal(commands.records[0].receipt, 'read-12');
    const eventsText = await (await fetch(`${restarted.url}/events?boot=1&after=0`)).text();
    assert.match(eventsText, /staging-B/);

    // —— 接班人用同一台账目录打开，更新设备地址后 recover：状态连续、不重复摄入 ——
    const successor = await LedgerApp.open(ledgerDir);
    await successor.connect('counter', restarted.url);
    const recovered = await successor.recover();
    assert.equal(recovered.unfinishedReviews.length, 0);
    assert.equal(successor.trip('show-1').furthestStep, 'staged');
    assert.equal(successor.state.boxes.B.status, 'staged');
    const syncAgain = await successor.sync(['counter']);
    assert.equal(syncAgain.counter.ingested, 0);

    // —— 全新台账（新一轮值班）连到同一窗口：读到上一轮备装事件作为现场证据 ——
    const fresh = await LedgerApp.create({ stateDir: freshLedgerDir, counterUrl: restarted.url });
    const freshSync = await fresh.sync(['counter']);
    assert.equal(freshSync.counter.ingested, 1);
    const evidence = fresh.state.evidence.find((e) => e.key === 'read-12');
    assert.ok(evidence);
    assert.equal(evidence.kind, 'staged');
    assert.equal(evidence.payload.proof, 'staging-B');
    assert.equal(evidence.payload.serial, 'B');
    // 新台账没有对应业务命令时，事件留档并标记 unmatched，而不是误改账
    assert.ok(freshSync.counter.unmatched.some((u) => u.kind === 'staged'));
  } finally {
    await Promise.all(sims.map(killChild));
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
