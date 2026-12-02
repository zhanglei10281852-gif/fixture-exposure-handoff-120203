import { formatRange, jointExposureBounds } from './intervals.mjs';

/**
 * 使用资格核定。
 *
 * 规则（来自 field-link.md 与 case.json 的工程数据）：
 *  - 盒子身份以实体 serial 为准；短标签 K 同时贴在 A、B 上，不能用标签定身份。
 *  - 温区只由“已确认的装入位置”决定（case.zones[location]）；没有位置证明的
 *    区间不能计作冷藏发生。
 *  - 同一 readingBoot 共享一个时钟偏移；暴露上下界按 boot 联合求极值。
 *  - 每个用途等级有额度 limits[grade]；资格要求保守的冷藏暴露上界不超过额度。
 *    若可行范围跨过额度，结论是 ambiguous（必须用复核工位收窄时钟），
 *    而不是把不同记录的上下界拼出一个“恰好合格”的数字。
 *  - limits[grade] === 0 表示该盒没有这个等级的额度（B 的 durable=0），
 *    即使测得暴露为 0 也不能承担耐久长试。
 */

export function exposureForBox(state, model, boxSerial, drifts = state.drifts) {
  const readings = state.readings.filter((reading) => reading.box === boxSerial);
  const records = readings.map((reading) => ({
    boot: reading.boot,
    local: reading.local,
    zones: model.zonesFor(reading.at),
  }));
  const cold = jointExposureBounds(records, drifts, (zone) => zone.hot === false);
  const hot = jointExposureBounds(records, drifts, (zone) => zone.hot === true);
  const confirmedTotal = jointExposureBounds(records, drifts, () => true);
  const unattributed = readings
    .filter((reading) => model.zonesFor(reading.at).length === 0)
    .map((reading) => ({ id: reading.id, at: reading.at, local: reading.local }));
  return { readings, cold, hot, confirmedTotal, unattributed };
}

export function evaluateEligibility(state, model, boxSerial, grade, drifts = state.drifts) {
  const box = model.box(boxSerial);
  if (!box) throw new Error(`未知盒子 ${boxSerial}`);
  const limit = box.limits?.[grade];
  const exposure = exposureForBox(state, model, boxSerial, drifts);
  const certificates = state.certificates.filter(
    (cert) => cert.box === boxSerial && cert.grade === grade,
  );
  const hasAllowance = typeof limit === 'number' && limit > 0;
  const hasCertificate = certificates.length > 0;

  const reasons = [];
  let verdict;
  if (exposure.readings.length === 0) {
    reasons.push(`盒 ${boxSerial} 没有任何温区读头记录或已确认装入段；暴露只能按 0 计，资格不能由温区证据现场核定`);
  }
  if (!hasAllowance && !hasCertificate) {
    verdict = 'unrated';
    reasons.push(`盒 ${boxSerial} 没有 ${grade} 等级额度（limits.${grade}=${limit}）也没有该等级现场证书`);
  } else {
    if (!hasAllowance) {
      reasons.push(`limits.${grade}=${limit}，但存在 ${grade} 证书，按证书资格处理`);
    }
    const { min, max } = exposure.cold;
    if (max <= limit) {
      verdict = 'eligible';
      reasons.push(`冷藏暴露联合范围 ${formatRange([min, max])} 分钟，保守上界 ${max} ≤ ${grade} 额度 ${limit}`);
    } else if (min > limit) {
      verdict = 'ineligible';
      reasons.push(`冷藏暴露联合下界 ${min} 已超过 ${grade} 额度 ${limit}（范围 ${formatRange([min, max])}）`);
    } else {
      verdict = 'ambiguous';
      reasons.push(
        `冷藏暴露可行范围 ${formatRange([min, max])} 跨过 ${grade} 额度 ${limit}：`
        + '同一 boot 的共享偏移未收窄，不能核定；需复核工位回证 clockVerified',
      );
    }
  }

  const driftDetail = [...new Set(exposure.readings.map((r) => r.boot))].map((boot) => ({
    boot,
    offsetRange: drifts[boot] ?? [0, 0],
    verifiedBy: state.driftProofs?.[boot] ?? null,
  }));

  return {
    box: boxSerial,
    tag: box.tag,
    grade,
    limit: limit ?? null,
    certificates,
    drift: driftDetail,
    evidenceReady: exposure.readings.length > 0 && exposure.unattributed.length === 0,
    exposure: {
      cold: exposure.cold,
      hot: exposure.hot,
      confirmedTotal: exposure.confirmedTotal,
      unattributed: exposure.unattributed,
    },
    worstCaseMargin: typeof limit === 'number' ? limit - exposure.cold.max : null,
    verdict,
    reasons,
    rule: '按已确认装入位置选取温区；同一 boot 共享偏移联合求界；以冷藏暴露保守上界对照等级额度',
  };
}

/** 一次给值班员看的候选盒对照表。 */
export function candidateTable(state, model, grade) {
  return Object.keys(model.case.boxes).map((serial) => {
    const result = evaluateEligibility(state, model, serial, grade);
    return {
      box: serial,
      tag: model.case.boxes[serial].tag,
      location: model.case.boxes[serial].location,
      verdict: result.verdict,
      evidenceReady: result.evidenceReady,
      limit: result.limit,
      coldRange: [result.exposure.cold.min, result.exposure.cold.max],
      certificates: result.certificates.map((c) => c.proof),
      reasons: result.reasons,
    };
  });
}

/** 复核回证收窄某个 readingBoot 的偏移范围（取交集，保留审计轨迹）。 */
export function narrowDrift(state, boot, offsetRange, proofMeta) {
  const before = state.drifts[boot] ?? [0, 0];
  const narrowed = [Math.max(before[0], offsetRange[0]), Math.min(before[1], offsetRange[1])];
  if (narrowed[0] > narrowed[1]) {
    throw new Error(`时钟回证偏移 ${formatRange(offsetRange)} 与既有范围 ${formatRange(before)} 矛盾`);
  }
  state.drifts[boot] = narrowed;
  state.driftProofs ??= {};
  state.driftProofs[boot] = {
    offset: narrowed,
    rawOffset: offsetRange,
    ...proofMeta,
  };
  return { before, after: narrowed };
}
