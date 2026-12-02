// 半开区间 [start, end) 与共享时钟漂移下的暴露上下界。
// 所有时间单位为模拟营业分钟。同一 readingBoot 内所有记录共享同一个偏移 δ，
// 因此对同一 boot 的多条记录必须联合求极值，不能把每条记录各自的上下界拼起来。

export const length = (span) => span[1] - span[0];

export const shiftSpan = (span, delta) => [span[0] + delta, span[1] + delta];

/** 两个半开区间的重合长度（不重合为 0；端点相接不算重合）。 */
export function overlapLength(a, b) {
  return Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0]));
}

export function touches(a, b) {
  return Math.max(a[0], b[0]) === Math.min(a[1], b[1]) && overlapLength(a, b) === 0;
}

/**
 * 当一条本地记录 [l0,l1) 的真实时刻为 [l0+δ, l1+δ)，δ ∈ drift=[d0,d1]，
 * 求它与固定温区 zone=[z0,z1) 重合长度的精确可行范围 [min,max]。
 *
 * 重合长度关于 δ 是分段线性函数，极值只可能出现在漂移端点或
 * 某个记录端点跨过温区端点的断点上。
 */
export function overlapRangeWithDrift(local, zone, drift) {
  const [d0, d1] = drift;
  const breaks = [d0, d1];
  for (const crossing of [
    zone[0] - local[0], // 记录起点进入温区起点
    zone[1] - local[0], // 记录起点越过温区终点
    zone[0] - local[1], // 记录终点进入温区起点
    zone[1] - local[1], // 记录终点越过温区终点
  ]) {
    if (Number.isFinite(crossing) && crossing >= d0 && crossing <= d1) breaks.push(crossing);
  }
  let min = Infinity;
  let max = -Infinity;
  for (const delta of [...new Set(breaks)]) {
    const value = overlapLength(shiftSpan(local, delta), zone);
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return [min, max];
}

/**
 * 一个 boot 内、按某类温区汇总的暴露函数 F_b(δ)。
 * terms: [{ local:[l0,l1], zone:[z0,z1] }]（同一 boot 的全部记录×目标温区）。
 * 返回 F_b 在 drift 上的精确 [min,max] 以及取到极值的 δ（便于审计）。
 */
export function bootExposureRange(terms, drift) {
  const [d0, d1] = drift;
  const breaks = new Set([d0, d1]);
  for (const term of terms) {
    for (const crossing of [
      term.zone[0] - term.local[0],
      term.zone[1] - term.local[0],
      term.zone[0] - term.local[1],
      term.zone[1] - term.local[1],
    ]) {
      if (Number.isFinite(crossing) && crossing >= d0 && crossing <= d1) breaks.add(crossing);
    }
  }
  const evaluate = (delta) =>
    terms.reduce((sum, term) => sum + overlapLength(shiftSpan(term.local, delta), term.zone), 0);
  let min = Infinity;
  let max = -Infinity;
  let atMin = d0;
  let atMax = d0;
  for (const delta of breaks) {
    const value = evaluate(delta);
    if (value < min) { min = value; atMin = delta; }
    if (value > max) { max = value; atMax = delta; }
  }
  return { min, max, atMin, atMax };
}

/**
 * 跨 boot 的累计暴露：不同 boot 的偏移彼此独立，所以总量的全局下界是各 boot
 * 下界之和、上界是各 boot 上界之和，且这些端点都能同时取到。
 * 同一 boot 内绝不逐条拼界——那正是题目禁止的“两个分别算出的上下界拼成一次暴露”。
 *
 * records: [{ boot, local, zones: [{span, kind}] }]
 * drifts:  { bootName: [lo, hi] }
 * pickZone: (zone) => boolean，例如只统计 cold 温区。
 */
export function jointExposureBounds(records, drifts, pickZone = () => true) {
  const byBoot = new Map();
  for (const record of records) {
    const drift = drifts[record.boot] ?? [0, 0];
    if (!byBoot.has(record.boot)) byBoot.set(record.boot, { drift, terms: [] });
    const bucket = byBoot.get(record.boot);
    for (const zone of record.zones ?? []) {
      if (pickZone(zone)) bucket.terms.push({ local: record.local, zone: zone.span });
    }
  }
  const perBoot = [];
  let min = 0;
  let max = 0;
  for (const [boot, bucket] of byBoot) {
    const range = bootExposureRange(bucket.terms, bucket.drift);
    perBoot.push({ boot, drift: bucket.drift, ...range });
    min += range.min;
    max += range.max;
  }
  return { min, max, perBoot };
}

/**
 * 一条带漂移的记录区间与一条固定观测区间（例如迟到的 openingObserved.range，
 * 其自身没有 boot）之间的重合范围。固定区间充当 zone 参数即可复用精确断点算法。
 * 返回 { min, max, possible }；possible 表示在漂移范围内是否存在正重合。
 */
export function overlapWithFixedRange(recordLocal, drift, fixedRange) {
  const [min, max] = overlapRangeWithDrift(recordLocal, fixedRange, drift);
  return { min, max, possible: max > 0 };
}

export const formatRange = (range) => `[${range[0]}, ${range[1]}]`;
