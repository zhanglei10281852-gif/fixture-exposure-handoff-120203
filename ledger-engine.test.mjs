import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LedgerApp } from './src/engine.mjs';
import { LedgerStore, ensurePriorList } from './src/store.mjs';
import { loadCaseModel } from './src/case-model.mjs';
import { BootConflict } from './src/field-client.mjs';
import { BusinessError } from './src/util.mjs';

const model = await loadCaseModel();

class FakeDevice {
  constructor(key, { wire = 'object', boot = 1 } = {}) {
    this.key = key;
    this.wire = wire;
    this.boot = boot;
    this.rows = [];
    this.commands = new Map();
    this.deviceCalls = 0;
  }
  async device() {
    this.deviceCalls += 1;
    return { source: this.key, role: 'fake', boot: this.boot, tail: this.rows.length, wire: this.wire, commands: ['review', 'load', 'loan', 'return', 'stage'] };
  }
  async events({ boot, after = 0, limit = 16 }) {
    if (boot !== this.boot) throw new BootConflict(this.boot);
    return { wire: this.wire, boot, rows: this.rows.slice(after, after + limit) };
  }
  async submitCommand({ id, verb, subject }) {
    const signature = JSON.stringify([verb, subject]);
    if (this.commands.has(id)) {
      const prev = this.commands.get(id);
      if (prev.signature !== signature) throw new BusinessError('COMMAND_ID_CONFLICT', '409');
      return { outcome: 'duplicate', record: { id, verb, subject, phase: prev.phase, receipt: prev.receipt } };
    }
    const record = { id, verb, subject, signature, phase: 'accepted', receipt: null };
    this.commands.set(id, record);
    return { outcome: 'accepted', record: { id, verb, subject, phase: 'accepted', receipt: null } };
  }
  async listCommands() {
    return [...this.commands.values()].map(({ signature, ...rest }) => rest);
  }
  emit(row) {
    this.rows.push({ seq: this.rows.length + 1, minute: row.minute ?? 0, ...row });
  }
  observe(commandId, receiptKey) {
    const c = this.commands.get(commandId);
    c.phase = 'observed';
    c.receipt = receiptKey;
  }
  rebootWith(rows = []) {
    this.boot += 1;
    this.rows = rows.map((row, i) => ({ seq: i + 1, minute: row.minute ?? 0, ...row }));
  }
}

async function newApp(t = null) {
  const stateDir = await mkdtemp(join(tmpdir(), 'ledger-engine-'));
  t?.after(() => rm(stateDir, { recursive: true, force: true }));
  const store = await LedgerStore.open(stateDir, model);
  ensurePriorList(store.state, model.consumer);
  const thermal = new FakeDevice('thermal');
  const counter = new FakeDevice('counter', { wire: 'lines' });
  const app = new LedgerApp({ store, model, clients: { thermal, counter } });
  return { app, stateDir, thermal, counter };
}

test('预约→交接前换盒：旧票与新票不同时有效，清单按同 trip 追加', async (t) => {
  const { app, counter } = await newApp(t);
  const first = await app.reserve({ orderId: 'display', box: 'A', at: 9, id: 'T-D-A' });
  assert.equal(first.ticket.status, 'active');

  // 重复预约同一订单被拒
  await assert.rejects(
    () => app.reserve({ orderId: 'display', box: 'B', at: 10 }),
    (error) => error.code === 'ORDER_ALREADY_RESERVED',
  );

  const swap = await app.swap({ orderId: 'display', fromBox: 'A', toBox: 'B', at: 15, id: 'T-D-B' });
  assert.equal(swap.oldTicket.status, 'superseded');
  assert.equal(swap.newTicket.status, 'active');
  assert.equal(app.state.tickets.filter((x) => x.order === 'display' && x.status === 'active').length, 1);
  assert.equal(app.state.boxes.A.status, 'at-location');
  assert.equal(app.state.boxes.B.status, 'reserved');

  await app.vehicleAsksList('display', { at: 15 });
  const stage = await app.handover({ kind: 'stage', box: 'B', trip: 'show-1', commandId: 'stage-B' });
  assert.equal(stage.handover.status, 'commanded');
  counter.emit({ key: 'read-12', kind: 'staged', minute: 15, payload: { serial: 'B', trip: 'show-1', proof: 'staging-B', command: 'stage-B' } });
  counter.observe('stage-B', 'read-12');
  const sync = await app.sync(['counter']);
  assert.equal(sync.counter.ingested, 1);
  assert.equal(app.state.boxes.B.status, 'staged');
  const view = app.trip('show-1');
  assert.equal(view.furthestStep, 'staged');
  assert.equal(view.rows.find((r) => r.boxSerial === 'B').stagedProof, 'staging-B');
});

test('清单签收后未真实退回禁止换盒；退回回证后可重办，原行保留并关联退回证明', async (t) => {
  const { app, counter } = await newApp(t);
  await app.reserve({ orderId: 'display', box: 'B', at: 9, id: 'T-D-B' });
  await app.vehicleAsksList('display', { at: 15 });
  await app.handover({ kind: 'load', box: 'B', trip: 'show-1', orderId: 'display', commandId: 'load-B' });
  counter.emit({ key: 'loaded-b', kind: 'loadingReceipt', minute: 27, payload: { serial: 'B', trip: 'show-1', proof: 'vehicle-D30', command: 'load-B' } });
  counter.observe('load-B', 'loaded-b');
  await app.sync(['counter']);
  assert.equal(app.trip('show-1').furthestStep, 'signed');

  // 已签收且无退回 → 换盒被硬拒
  await assert.rejects(
    () => app.swap({ orderId: 'display', fromBox: 'B', toBox: 'A', at: 28 }),
    (error) => error.code === 'LIST_SIGNED_NEEDS_REAL_RETURN',
  );

  // 普通资格盒不能顶替耐久订单（display 才允许替换；endurance 不允许）
  await assert.rejects(
    () => app.swap({ orderId: 'endurance', fromBox: 'A', toBox: 'B' }),
    (error) => error.code === 'SUBSTITUTION_NOT_AUTHORIZED',
  );

  // 真实退回回证
  await app.handover({ kind: 'return', box: 'B', trip: 'show-1', commandId: 'return-B' });
  counter.emit({ key: 'returned-b', kind: 'returned', minute: 36, payload: { serial: 'B', proof: 'return-B36', command: 'return-B' } });
  counter.observe('return-B', 'returned-b');
  await app.sync(['counter']);
  const before = app.trip('show-1');
  const bRow = before.rows.find((r) => r.boxSerial === 'B');
  assert.equal(bRow.returnProof, 'return-B36');
  assert.equal(app.state.boxes.B.status, 'returned');

  // 重办换盒 B→A：旧行保留、新替换行同 trip 互链
  const redo = await app.swap({ orderId: 'display', fromBox: 'B', toBox: 'A', at: 37, id: 'T-D-A-REDO' });
  assert.equal(redo.newTicket.kind, 'replacement');
  const after = app.trip('show-1');
  const oldRow = after.rows.find((r) => r.id === redo.listRow.linkedRowId);
  assert.ok(oldRow, '原清单行必须保留');
  assert.equal(oldRow.loadedProof, 'vehicle-D30');
  assert.equal(oldRow.returnProof, 'return-B36');
  assert.equal(redo.listRow.role, 'replacement');
  assert.equal(redo.listRow.linkedRowId, oldRow.id);
  // 调度原字段仍按四字段输出，且同一 trip 可查到全部行
  const fields = after.consumerRows;
  assert.deepEqual(fields.map((r) => [r.boxSerial, r.loadedProof]), [
    ['A', null],        // consumer.json 上一轮 prior 样例
    ['B', 'vehicle-D30'], // 原签收行留痕
    ['A', null],        // 重办新行（待装车）
  ]);
});

test('耐久借出资格闸口：复核前 A 歧义与 B 无耐久额度都不能借出；复核回证后 A 可借', async (t) => {
  const { app, thermal, counter } = await newApp(t);
  // B 只有普通资格 → loan 被拒且命令未发出
  await assert.rejects(
    () => app.handover({ kind: 'loan', box: 'B', orderId: 'endurance', at: 20 }),
    (error) => error.code === 'QUALIFICATION_NOT_ESTABLISHED',
  );
  assert.equal(counter.commands.size, 0);

  // A 在复核收窄前为 ambiguous → 同样不能借
  await assert.rejects(
    () => app.handover({ kind: 'loan', box: 'A', orderId: 'endurance', at: 20 }),
    (error) => error.code === 'QUALIFICATION_NOT_ESTABLISHED',
  );

  // 安排复核并投放 clockVerified
  await app.scheduleReview({ box: 'A', orderId: 'endurance', at: 18, commandId: 'bench-proof' });
  thermal.emit({ key: 'read-12', kind: 'clockVerified', minute: 24, payload: {
    box: 'A', readingBoot: 'bootA', offset: [0, 0], proof: 'calibration-24', command: 'bench-proof',
  } });
  thermal.observe('bench-proof', 'read-12');
  await app.sync(['thermal']);
  const review = app.state.reviews[0];
  assert.equal(review.status, 'confirmed');
  assert.deepEqual(app.state.drifts.bootA, [0, 0]);
  assert.equal(app.eligibility('A', 'durable').verdict, 'eligible');

  // 现在可以借出 A
  const loan = await app.handover({ kind: 'loan', box: 'A', orderId: 'endurance', at: 26, commandId: 'loan-A' });
  assert.equal(loan.handover.status, 'commanded');
  counter.emit({ key: 'loan-a', kind: 'handedOut', minute: 26, payload: { serial: 'A', order: 'endurance', proof: 'loan-A26', command: 'loan-A' } });
  counter.observe('loan-A', 'loan-a');
  await app.sync(['counter']);
  assert.equal(app.state.boxes.A.status, 'loaned');
  assert.equal(app.state.boxes.A.currentOrder, 'endurance');
  const trace = app.traceLoan('endurance', 'A');
  assert.ok(trace.some((s) => s.step === 'review-receipt'));
  assert.ok(trace.some((s) => s.step === 'eligibility-established'));
  assert.ok(trace.some((s) => s.step === 'handover' && s.receipt?.proof === 'loan-A26'));
});

test('设备 boot 冲突：旧游标 409 后重建代次并继续摄入', async (t) => {
  const { app, thermal } = await newApp(t);
  thermal.emit({ key: 'rack-a', kind: 'hotInterval', minute: 6, payload: {
    zone: 'rack', span: [4, 7], readingBoot: 'bootA', boxLocal: [6, 9],
  } });
  let sync = await app.sync(['thermal']);
  assert.equal(sync.thermal.ingested, 1);
  assert.equal(app.state.devices.thermal.cursor, 1);

  // 网关换代：新 boot 只有新事件
  thermal.rebootWith([
    { key: 'open-late', kind: 'openingObserved', minute: 29, payload: { range: [3, 6], certainty: 'bounded' } },
  ]);
  sync = await app.sync(['thermal']);
  assert.equal(app.state.devices.thermal.boot, 2);
  assert.equal(app.state.devices.thermal.cursor, 1);
  assert.equal(app.state.devices.thermal.generations.length, 1);
  assert.equal(sync.thermal.ingested, 1);
  assert.equal(app.state.evidence.length, 2);
  // 迟到证据产生冲突单（A 此时尚未借出，无在外盒 → 不建单但证据留档）
  assert.equal(app.state.discrepancies.length, 0);
});

test('盒级占用互斥：同一实体盒不能被两个订单同时占用；待装盒须退回才能再派', async (t) => {
  const { app, counter } = await newApp(t);
  await app.reserve({ orderId: 'display', box: 'A', at: 9, id: 'T-D-A' });
  await app.reserve({ orderId: 'side', box: 'C', at: 16, id: 'T-S-C' });

  // C 已被 side 有效票占用，display 换盒到 C 必须被盒级互斥拒绝
  await assert.rejects(
    () => app.swap({ orderId: 'display', fromBox: 'A', toBox: 'C', at: 15 }),
    (error) => error.code === 'BOX_DOUBLE_BOOKED',
  );

  // display 合法换盒到柜内 B，随后 B 提前备装进入待装区
  await app.swap({ orderId: 'display', fromBox: 'A', toBox: 'B', at: 15, id: 'T-D-B' });
  await app.handover({ kind: 'stage', box: 'B', trip: 'show-1', commandId: 'stage-B' });
  counter.emit({ key: 'read-12', kind: 'staged', minute: 15, payload: { serial: 'B', trip: 'show-1', proof: 'staging-B', command: 'stage-B' } });
  counter.observe('stage-B', 'read-12');
  await app.sync(['counter']);
  assert.equal(app.state.boxes.B.status, 'staged');

  // 待装区的 B 未办退回前，不能被其他订单再预约（恢复柜内可领先办退回）
  await assert.rejects(
    () => app.reserve({ orderId: 'endurance', box: 'B', at: 17 }),
    (error) => error.code === 'BOX_NOT_AVAILABLE',
  );
});

test('recover 补提交缺失命令并汇总未结束复核（接班人场景）', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'ledger-recover-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const store = await LedgerStore.open(stateDir, model);
  ensurePriorList(store.state, model.consumer);
  const thermal = new FakeDevice('thermal');
  const app = new LedgerApp({ store, model, clients: { thermal } });
  // 台账里有一条已创建但设备侧不存在的复核命令（模拟设备状态文件被换/丢失）
  const review = {
    id: 'rev-x', box: 'A', order: 'endurance', device: 'thermal', port: 1, slot: [18, 24],
    scheduledAt: 18, commandId: 'bench-proof', status: 'booked', commandPhase: null, proof: null, history: [],
  };
  app.state.reviews.push(review);
  await app.save();

  // 新进程式打开同一目录，但客户端是新的 FakeDevice（命令记录为空）
  const reopened = await LedgerApp.open(stateDir);
  reopened.clients.thermal = thermal;
  const result = await reopened.recover();
  assert.equal(result.resubmitted.length, 1);
  assert.equal(thermal.commands.has('bench-proof'), true);
  assert.ok(result.unfinishedReviews.some((r) => r.commandId === 'bench-proof'));
});
