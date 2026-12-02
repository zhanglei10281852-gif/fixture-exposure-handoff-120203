import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  overlapLength, overlapRangeWithDrift, jointExposureBounds, bootExposureRange,
  overlapWithFixedRange,
} from './src/intervals.mjs';
import { loadCaseModel } from './src/case-model.mjs';
import { LedgerStore } from './src/store.mjs';
import { evaluateEligibility, narrowDrift } from './src/eligibility.mjs';

const model = await loadCaseModel();

test('半开区间：端点相接不算重合', () => {
  assert.equal(overlapLength([6, 9], [4, 7]), 1); // [6,7)
  assert.equal(overlapLength([7, 10], [4, 7]), 0); // 7 是边界
  assert.equal(overlapLength([4, 7], [4, 7]), 3);
});

test('A 的 rack 记录在 bootA 共享漂移 [-2,1] 下：冷藏重合范围精确为 [0,3]', () => {
  // 本地 [6,9)，rack 冷藏段 [7,15)
  const range = overlapRangeWithDrift([6, 9], [7, 15], [-2, 1]);
  assert.deepEqual(range, [0, 3]);
  // 热段 [4,7) 的范围也是 [0,3]，但极值在相反的漂移端点取到
  const hot = overlapRangeWithDrift([6, 9], [4, 7], [-2, 1]);
  assert.deepEqual(hot, [0, 3]);
  // δ=-2 时整条记录 [4,7) 恰好落在热段
  assert.equal(overlapLength([4, 7], [4, 7]), 3);
  // δ=+1 时整条记录 [7,10) 落在冷段
  assert.equal(overlapLength([7, 10], [7, 15]), 3);
});

test('同一 boot 多条记录必须联合求界，不能逐条拼上下界', () => {
  // 两条记录共享同一个 δ，但各自的暴露极值在相反的漂移端点取到：
  //  T1 local [6,9] 对冷段 [7,15]：上界 3 在 δ=+1（整条滑入冷段）
  //  T2 local [12,15] 对冷段 [7,15]：上界 3 在 δ=-2..0（整条留在段内）
  // 错误拼法会把两个上界 3+3=6 当成同一次累计暴露；联合上界只有 5。
  const two = [
    { local: [6, 9], zone: [7, 15] },
    { local: [12, 15], zone: [7, 15] },
  ];
  const result = bootExposureRange(two, [-2, 1]);
  assert.equal(result.max, 5);
  assert.equal(result.min, 3);
  // 联合极值必须由同一个 δ 取到（审计点可复算）
  for (const [delta, expected] of [[result.atMin, result.min], [result.atMax, result.max]]) {
    const value = two.reduce(
      (sum, term) => sum + overlapLength([term.local[0] + delta, term.local[1] + delta], term.zone), 0,
    );
    assert.equal(value, expected);
  }
  const separate1 = overlapRangeWithDrift([6, 9], [7, 15], [-2, 1]);
  const separate2 = overlapRangeWithDrift([12, 15], [7, 15], [-2, 1]);
  assert.deepEqual(separate1, [0, 3]);
  assert.deepEqual(separate2, [2, 3]);
  assert.equal(separate1[1] + separate2[1], 6); // 被禁止的拼接
  assert.ok(result.max < separate1[1] + separate2[1]);
});

test('跨 boot 独立偏移的累计界可相加且同时可达', () => {
  const records = [
    { boot: 'bootA', local: [6, 9], zones: [{ span: [7, 15], hot: false }] },
    { boot: 'bootB', local: [2, 5], zones: [{ span: [0, 20], hot: false }] },
  ];
  const bounds = jointExposureBounds(records, { bootA: [-2, 1], bootB: [0, 0] });
  assert.equal(bounds.min, 0 + 3);
  assert.equal(bounds.max, 3 + 3);
  assert.equal(bounds.perBoot.length, 2);
});

test('迟到区间 [3,6] 与 A 历史漂移映射的重合范围 [0,2]，复核后 δ=0 时为 0', () => {
  const historical = overlapWithFixedRange([6, 9], [-2, 1], [3, 6]);
  assert.deepEqual(historical, { min: 0, max: 2, possible: true });
  const verified = overlapWithFixedRange([6, 9], [0, 0], [3, 6]);
  assert.deepEqual(verified, { min: 0, max: 0, possible: false });
});

function freshState() {
  const store = LedgerStore.fromState({
    schema: 1,
    drifts: structuredClone(model.case.clockRange),
    driftProofs: {},
    readings: model.case.reads.map((read, index) => ({
      id: `seed-reading-${read.box}-${index}`, box: read.box, boot: read.boot,
      local: structuredClone(read.local), at: read.at, origin: 'case', linkedEvidenceId: null,
    })),
    certificates: Object.entries(model.case.boxes)
      .filter(([, box]) => box.ordinaryCertificate)
      .map(([box, spec]) => ({ id: `cert-${box}`, box, grade: 'ordinary', proof: spec.ordinaryCertificate, source: 'case' })),
    boxes: {}, orders: {}, tickets: [], reviews: [], handovers: [], evidence: [], evidenceIndex: {},
    lists: {}, discrepancies: [], journal: [], devices: {}, syncMeta: {},
  }, '/tmp/ledger-math-test');
  return store.state;
}

test('资格核定：复核前 A durable=ambiguous（冷藏跨额度 2），复核收窄后 eligible（恰好 2）', () => {
  const state = freshState();
  const before = evaluateEligibility(state, model, 'A', 'durable');
  assert.equal(before.verdict, 'ambiguous');
  assert.deepEqual([before.exposure.cold.min, before.exposure.cold.max], [0, 3]);
  assert.equal(before.limit, 2);

  narrowDrift(state, 'bootA', [0, 0], { proof: 'calibration-24', at: 24 });
  const after = evaluateEligibility(state, model, 'A', 'durable');
  assert.equal(after.verdict, 'eligible');
  assert.deepEqual([after.exposure.cold.min, after.exposure.cold.max], [2, 2]);
  assert.equal(after.worstCaseMargin, 0); // 恰好在额度边界，半开区间允许
});

test('资格核定：B durable=unrated（额度 0，冷藏 3），B ordinary=eligible（证书 B-normal）', () => {
  const state = freshState();
  const durable = evaluateEligibility(state, model, 'B', 'durable');
  assert.equal(durable.verdict, 'unrated');
  assert.equal(durable.limit, 0);
  const ordinary = evaluateEligibility(state, model, 'B', 'ordinary');
  assert.equal(ordinary.verdict, 'eligible');
  assert.deepEqual([ordinary.exposure.cold.min, ordinary.exposure.cold.max], [3, 3]);
  assert.ok(ordinary.certificates.some((c) => c.proof === 'B-normal'));
});

test('资格核定：C 无温区记录但持 C-normal，ordinary eligible 且证据未就绪被标注', () => {
  const state = freshState();
  const result = evaluateEligibility(state, model, 'C', 'ordinary');
  assert.equal(result.verdict, 'eligible');
  assert.equal(result.evidenceReady, false);
  assert.ok(result.reasons.some((r) => r.includes('没有任何温区读头记录')));
});
