import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runDrill } from './src/drill.mjs';

test('完整剧本演练：真实双模拟器上完成预约/换盒/复核跨代/交接/归还/冲突处置', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'ledger-drill-test-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const report = await runDrill({ stateDir, keepState: false });

  const failed = report.beats.filter((b) => !b.ok);
  assert.deepEqual(failed, [], '所有节拍应成功：' + failed.map((b) => `${b.name}:${b.error}`).join('; '));

  // 资格数学是剧本的核心拐点
  assert.equal(report.eligibility.beforeReview.A.verdict, 'ambiguous');
  assert.deepEqual(report.eligibility.beforeReview.A.cold, { min: 0, max: 3, perBoot: report.eligibility.beforeReview.A.cold.perBoot });
  assert.equal(report.eligibility.beforeReview.B.verdict, 'unrated');
  assert.equal(report.eligibility.afterReview.verdict, 'eligible');
  assert.equal(report.eligibility.afterReview.cold.max, 2);
  assert.deepEqual(report.eligibility.afterReview.driftAfter, [0, 0]);

  // 三项承诺全部凭真实回证兑现
  const byOrder = Object.fromEntries(report.plan.promises.map((p) => [p.order, p]));
  for (const order of ['display', 'endurance', 'side']) {
    assert.equal(byOrder[order].status, 'secured', `${order} 应兑现：${JSON.stringify(byOrder[order].steps.filter((s) => !s.done))}`);
  }
  assert.equal(byOrder.display.securedAt, 27);
  assert.equal(byOrder.endurance.securedAt, 26);
  assert.equal(byOrder.side.securedAt, 20);

  // 迟到复核证明情景：29+4>28 → 耐久失败，展陈/侧边仍兑现
  const late = report.plan.contingency.scenarios.find((s) => s.id === 'review-proof-late');
  assert.equal(late.affected[0].outcome, 'missed');
  assert.deepEqual(late.surviving.sort(), ['display', 'side']);

  // 占用时间线包含复核工位 [18,24) 与待装区 [15,27)
  const reviewOcc = report.plan.occupancy.find((o) => o.resource.includes('复核工位') && o.box === 'A');
  assert.deepEqual([reviewOcc.start, reviewOcc.end], [18, 24]);
  const stagingOcc = report.plan.occupancy.find((o) => o.resource === '车辆待装区');
  assert.deepEqual([stagingOcc.start, stagingOcc.end], [15, 27]);

  // 清单原字段：上一轮 A/null 保留，B 签收 vehicle-D30，退回 return-B36 关联
  const rows = report.finalTrip.consumerRows;
  assert.deepEqual(rows, [
    { trip: 'show-1', order: 'display', boxSerial: 'A', loadedProof: null },
    { trip: 'show-1', order: 'display', boxSerial: 'B', loadedProof: 'vehicle-D30' },
  ]);
  const bRow = report.finalTrip.rows.find((r) => r.boxSerial === 'B');
  assert.equal(bRow.returnProof, 'return-B36');

  // 迟到冲突：D-001 主关联 A，依据链包含跨代与全部回证，处置闭环
  assert.equal(report.conflict.discrepancyId, 'D-001');
  assert.equal(report.conflict.primaryBox, 'A');
  assert.ok(report.conflict.links.some((l) => l.box === 'A' && l.confidence === 'strong'));
  const steps = report.conflict.basisTrace.map((s) => s.step);
  assert.ok(steps.includes('order-request'));
  assert.ok(steps.includes('review-scheduled'));
  assert.ok(steps.includes('gateway-generation-change'));
  assert.ok(steps.includes('review-receipt'));
  assert.ok(steps.includes('eligibility-established'));
  const loanStep = report.conflict.basisTrace.find((s) => s.step === 'handover');
  assert.equal(loanStep.receipt.proof, 'loan-A26');
  assert.equal(report.conflictAfterDispose.status, 'disposed');
  assert.equal(report.conflictAfterDispose.disposition.proof, 'RETURN-A-45');
  assert.equal(report.finalStatus.boxes.find((b) => b.serial === 'A').status, 'returned');
  // C 独立用途未受冲突影响
  assert.equal(report.finalStatus.boxes.find((b) => b.serial === 'C').status, 'handed-over');

  // 两台设备上的五个业务命令都真正提交并被现场回证观察到
  const thermalCmds = report.deviceCommands.thermal;
  const counterCmds = report.deviceCommands.counter;
  const expected = {
    thermal: [['bench-proof', 'review', 'A', 'observed', 'read-12']],
    counter: [
      ['stage-B-show-1', 'stage', 'B', 'observed', 'read-12'],
      ['loan-A-endurance', 'loan', 'A', 'observed', 'loan-a'],
      ['load-B-show-1', 'load', 'B', 'observed', 'loaded-b'],
      ['return-B-36', 'return', 'B', 'observed', 'returned-b'],
    ],
  };
  for (const [key, want] of Object.entries(expected)) {
    const records = key === 'thermal' ? thermalCmds : counterCmds;
    for (const [id, verb, subject, phase, receipt] of want) {
      const rec = records.find((r) => r.id === id);
      assert.ok(rec, `设备 ${key} 应有命令 ${id}`);
      assert.equal(rec.verb, verb);
      assert.equal(rec.subject, subject);
      assert.equal(rec.phase, phase, `${id} 应被回证观察`);
      assert.equal(rec.receipt, receipt);
    }
  }
});
