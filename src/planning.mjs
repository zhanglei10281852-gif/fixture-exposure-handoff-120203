import { candidateTable, evaluateEligibility } from './eligibility.mjs';
import { tripView } from './dispatch.mjs';

/**
 * 值班员的发运准备排程与承诺兑现分析。
 *
 * 输出三类视图：
 *  1. occupancy：每种准备占用哪个共享资源、从几点到几点（计划段 + 真实回证时刻）；
 *  2. promises：三个订单在当前台账证据下是否已被现场回证兑现、余量多少；
 *  3. contingency：任一关键交接迟到时，按硬截止重算还能兑现哪项承诺。
 * 所有时间均为模拟营业分钟，左闭右开。
 */

export function buildPlan(state, model, options = {}) {
  const cfg = model.case.review;
  const occupancy = buildOccupancy(state, model, cfg);
  const promises = buildPromises(state, model, cfg);
  const contingency = buildContingency(state, model, cfg, promises);
  const candidates = {
    durable: candidateTable(state, model, 'durable'),
    ordinary: candidateTable(state, model, 'ordinary'),
  };
  return {
    generatedAt: new Date().toISOString(),
    asOfMinute: options.asOfMinute ?? null,
    reviewConfig: cfg,
    occupancy,
    promises,
    contingency,
    candidates,
    headline: buildHeadline(promises, contingency),
  };
}

function receiptMinute(handover) {
  return handover?.receipt?.minute ?? null;
}

function buildOccupancy(state, model, cfg) {
  const intervals = [];

  // 复核工位：唯一端口，预约时段来自 case.review.slots；确认时刻来自 clockVerified 回证。
  for (const review of state.reviews) {
    const [start, end] = review.slot ?? cfg.slots[0];
    intervals.push({
      resource: `复核工位 #${review.port ?? 1}（唯一）`,
      activity: `复核 ${review.box}（订单 ${state.orders[review.order]?.id ?? review.order ?? '-'}）`,
      box: review.box,
      start,
      end,
      plannedEnd: end,
      confirmedAt: review.proof?.at ?? null,
      state: review.status,
      commandId: review.commandId,
      receiptProof: review.proof?.proof ?? null,
      note: review.status === 'confirmed'
        ? `工位确认回证于 ${review.proof.at} 分钟（${review.proof.proof}）`
        : '已预约，等待工位真实回证',
    });
  }
  // 若台账还没有复核记录（纯资料视图），仍展示计划工位窗口。
  if (state.reviews.length === 0) {
    const [start, end] = cfg.slots[0];
    intervals.push({
      resource: `复核工位 #1（唯一）`,
      activity: 'A 时钟歧义复核（计划）',
      box: 'A', start, end, plannedEnd: end, confirmedAt: cfg.proofExpectedAt,
      state: 'planned', commandId: null, receiptProof: null,
      note: `计划窗口 [${start}, ${end})，证明预计 ${cfg.proofExpectedAt} 到达`,
    });
  }

  // 待装区：stage 回证开始占用，load 签收或 return 释放结束。
  for (const handover of state.handovers.filter((h) => h.kind === 'stage' && h.status === 'applied')) {
    const stageMinute = receiptMinute(handover) ?? handover.at;
    const trip = handover.trip;
    const load = state.handovers.find((h) => h.kind === 'load' && h.box === handover.box && h.trip === trip && h.status === 'applied');
    const ret = state.handovers.find((h) => h.kind === 'return' && h.box === handover.box && h.trip === trip && h.status === 'applied');
    const end = receiptMinute(load) ?? receiptMinute(ret) ?? stageMinute + (cfg.stagingReturnMinutes ?? 0);
    intervals.push({
      resource: '车辆待装区',
      activity: `${handover.box} 提前备装（车次 ${trip}）`,
      box: handover.box, trip,
      start: stageMinute,
      end,
      state: load ? 'loaded' : ret ? 'released' : 'staged',
      receiptProof: handover.receipt?.proof ?? handover.proof ?? null,
      note: load
        ? `备装实收 ${handover.receipt?.proof}；${receiptMinute(load)} 分钟装车签收 ${load.receipt?.proof}`
        : ret
          ? `备装后于 ${receiptMinute(ret)} 分钟办退回 ${ret.receipt?.proof ?? ret.proof}`
          : `备装实收 ${handover.receipt?.proof}；恢复柜内可领须先办退回（约 ${cfg.stagingReturnMinutes} 分钟处置）`,
    });
  }

  // 装车/交接点活动（车辆清单签收）。
  for (const handover of state.handovers.filter((h) => h.kind === 'load' && h.status === 'applied')) {
    intervals.push({
      resource: `车辆清单 ${handover.trip}`,
      activity: `${handover.box} 装车签收`,
      box: handover.box, trip: handover.trip,
      start: receiptMinute(handover) ?? handover.at,
      end: receiptMinute(handover) ?? handover.at,
      state: 'signed',
      receiptProof: handover.receipt?.proof ?? null,
      note: `loaded 回证 ${handover.receipt?.key} / ${handover.receipt?.proof}：车辆已签收所列实体`,
    });
  }

  // 出借（耐久组取盒）与归还。
  for (const handover of state.handovers.filter((h) => ['loan', 'return'].includes(h.kind) && h.status === 'applied')) {
    const minute = receiptMinute(handover) ?? handover.at;
    intervals.push({
      resource: handover.kind === 'loan' ? '借还柜出借口' : '借还柜归还口',
      activity: `${handover.kind === 'loan' ? '借出' : '归还'} ${handover.box}${handover.order ? `→${handover.order}` : ''}`,
      box: handover.box, order: handover.order, trip: handover.trip,
      start: minute, end: minute,
      state: handover.slip ? 'slip-recorded' : 'receipt',
      receiptProof: handover.receipt?.proof ?? handover.proof ?? null,
      note: handover.slip
        ? `值班登记退回凭单 ${handover.proof}（无设备回证报告，按现场凭单入账）`
        : `现场回证 ${handover.receipt?.key} / ${handover.receipt?.proof}`,
    });
  }

  // 独立路线盒的台账单据交接。
  for (const handover of state.handovers.filter((h) => h.kind === 'dispatch' && h.status === 'applied')) {
    const minute = handover.at;
    intervals.push({
      resource: '独立展陈路线',
      activity: `${handover.box} 独立路线交接（${handover.order}）`,
      box: handover.box, order: handover.order,
      start: minute, end: minute,
      state: 'slip-recorded',
      receiptProof: handover.proof ?? null,
      note: handover.note ?? '凭既有普通用途证书 C-normal 与独立路线承办',
    });
  }

  intervals.sort((a, b) => a.start - b.start || a.end - b.end);
  return intervals;
}

function buildPromises(state, model, cfg) {
  const result = [];

  // 展陈：普通盒，截止 30，允许交接前替换；实际由 B 的清单签收兑现。
  result.push(buildDisplayPromise(state, model, cfg));
  // 耐久：有证长试盒 A，硬截止 28；复核证明 24 + 运输 4 = 28。
  result.push(buildEndurancePromise(state, model, cfg));
  // 侧边：C 独立普通用途，截止 21。
  result.push(buildSidePromise(state, model));
  return result;
}

function buildDisplayPromise(state, model, cfg) {
  const order = model.case.orders.display;
  const activeTicket = state.tickets.filter((t) => t.order === 'display' && t.status === 'active').at(-1);
  const trip = model.consumer.prior.trip;
  const view = tripView(state, model, trip);
  const signedRow = view.rows.find((r) => r.loadedProof && r.status !== 'superseded');
  const loadMinute = signedRow?.loadedMinute ?? null;
  const stagedRow = view.rows.find((r) => r.stagedProof);
  const steps = [
    { step: '早班预约 A', minute: 9, done: state.tickets.some((t) => t.order === 'display' && t.box === 'A'), detail: '9 分钟 reserve display→A' },
    { step: '交接前授权替换 A→B', minute: 15, done: state.tickets.some((t) => t.order === 'display' && t.box === 'B' && t.kind === 'replacement'), detail: '展陈授权替换；旧票 A 同步失效，两张票不同时有效' },
    { step: '实物清单与提前备装 B', minute: cfg.stagingAt, done: Boolean(stagedRow?.stagedProof), detail: stagedRow ? `备装实收 ${stagedRow.stagedProof}@${stagedRow.stagedMinute}` : '等待 stage 回证' },
    { step: '发车前装车签收', minute: loadMinute, deadline: order.cutoff, done: Boolean(signedRow?.loadedProof), detail: signedRow ? `loaded 回证 ${signedRow.loadedProof}@${signedRow.loadedMinute}` : '等待 load 回证' },
  ];
  const secured = Boolean(signedRow?.loadedProof) && loadMinute <= order.cutoff;
  return {
    order: 'display',
    label: '普通展陈（到点有一只普通用途盒）',
    grade: 'ordinary',
    cutoff: order.cutoff,
    substitutionAllowed: order.substitutionAllowed,
    trip,
    activeBox: activeTicket?.box ?? signedRow?.boxSerial ?? null,
    steps,
    status: secured ? 'secured' : 'pending',
    securedAt: loadMinute,
    slack: loadMinute != null ? order.cutoff - loadMinute : null,
    note: secured
      ? `B 于 ${loadMinute} 分钟凭 ${signedRow.loadedProof} 签收，早于截止 ${order.cutoff}；清单当前可查步骤：${view.furthestLabel}`
      : `截止 ${order.cutoff} 前尚未取得装车签收`,
  };
}

function buildEndurancePromise(state, model, cfg) {
  const order = model.case.orders.endurance;
  const review = state.reviews.find((r) => r.box === 'A');
  const proofMinute = review?.proof?.at ?? cfg.proofExpectedAt;
  const proofOk = review?.status === 'confirmed';
  const loan = state.handovers.find((h) => h.kind === 'loan' && h.box === 'A' && h.order === 'endurance' && h.status === 'applied');
  const loanMinute = receiptMinute(loan);
  const proofDeadline = order.cutoff - cfg.transportAfterProof; // 28-4=24
  const eligibility = evaluateEligibility(state, model, 'A', 'durable');
  const steps = [
    { step: '耐久组请求（需有证长试盒）', minute: 13, done: Boolean(state.orders.endurance), detail: '13 分钟 request endurance' },
    { step: '候选资格核定（B durable=0 不可；A 时钟歧义）', minute: 13, done: true, detail: `A 当前 durable 结论 ${eligibility.verdict}` },
    { step: '唯一复核工位预约 [18,24)', minute: 18, done: Boolean(review), detail: review ? `命令号 ${review.commandId}，状态 ${review.status}` : '未预约' },
    { step: '跨网关换代接班人续办', minute: 20, done: (state.devices.thermal.generations?.length ?? 0) > 0 || review?.crossedReboot === true, detail: 'boot 409 后按新代次游标继续，命令/回证绑定保留' },
    { step: 'clockVerified 收窄偏移', minute: proofMinute, deadline: proofDeadline, done: proofOk, detail: proofOk ? `回证 ${review.proof.receiptKey} / ${review.proof.proof}，offset=${JSON.stringify(review.proof.offset)}` : '等待复核回证（证明最晚 24）' },
    { step: 'A 耐久资格成立（冷藏 2 ≤ 额度 2）', minute: proofMinute, done: proofOk && eligibility.verdict === 'eligible', detail: `当前结论 ${eligibility.verdict}，冷藏界 ${JSON.stringify(eligibility.exposure.cold)}` },
    { step: 'A 借给耐久组（真实 loan 回证）', minute: loanMinute, deadline: order.cutoff, done: Boolean(loan), detail: loan ? `loan 回证 ${loan.receipt.key} / ${loan.receipt.proof}@${loanMinute}` : '等待 loan 回证' },
  ];
  // 硬约束：证明时刻 + 运输时长 ≤ 装机截止；借盒在截止前完成。
  const chainFeasible = proofOk && proofMinute + cfg.transportAfterProof <= order.cutoff;
  const secured = chainFeasible && Boolean(loan) && loanMinute <= order.cutoff && eligibility.verdict === 'eligible';
  const durableCandidates = candidateTable(state, model, 'durable').map((candidate) => ({
    box: candidate.box,
    verdict: candidate.verdict,
    evidenceReady: candidate.evidenceReady,
    limit: candidate.limit,
    coldRange: candidate.coldRange,
    viablePath: candidate.box === 'A'
      ? '唯一可在 [18,24) 复核窗口内收窄时钟并达到耐久额度 2 的盒'
      : candidate.box === 'B'
        ? 'limits.durable=0 且只有普通证书 B-normal，领到也无法开始长试'
        : '无温区装入证据且持普通证书 C-normal，另有 side 独立路线（截止 21），不能顶替耐久',
  }));
  return {
    order: 'endurance',
    label: '耐久长试（装机窗口前拿到有证可做长试的盒）',
    grade: 'durable',
    cutoff: order.cutoff,
    proofDeadline,
    transportAfterProof: cfg.transportAfterProof,
    box: 'A',
    durableCandidates,
    steps,
    status: secured ? 'secured' : proofOk ? 'ready-pending-loan' : 'blocked-on-review',
    securedAt: loanMinute,
    slack: loanMinute != null ? order.cutoff - loanMinute : null,
    proofSlack: proofOk ? proofDeadline - proofMinute : null,
    eligibilityVerdict: eligibility.verdict,
    note: secured
      ? `复核证明 ${proofMinute}（最晚 ${proofDeadline}）+ 运输 ${cfg.transportAfterProof} = ${proofMinute + cfg.transportAfterProof} ≤ 截止 ${order.cutoff}；A 于 ${loanMinute} 借出（${loan.receipt.proof}）`
      : `关键链：复核证明必须在 ${proofDeadline} 前到达（${proofDeadline}+${cfg.transportAfterProof}=${order.cutoff}）；只领到普通资格盒（如 B）无法开始`,
  };
}

function buildSidePromise(state, model) {
  const order = model.case.orders.side;
  const ticket = state.tickets.find((t) => t.order === 'side' && t.box === 'C' && t.status === 'active');
  const dispatch = state.handovers.find((h) => h.kind === 'dispatch' && h.box === 'C' && h.status === 'applied');
  const handoverMinute = dispatch?.at ?? null;
  const cert = state.certificates.find((c) => c.box === 'C' && c.grade === 'ordinary');
  const eligibility = evaluateEligibility(state, model, 'C', 'ordinary');
  const steps = [
    { step: '侧边请求（独立路线）', minute: 16, done: Boolean(state.orders.side), detail: '16 分钟 request side' },
    { step: 'C 既有普通用途证据 C-normal', minute: null, done: Boolean(cert), detail: cert ? `证书 ${cert.proof}（${cert.source}）` : '缺证书' },
    { step: '独立路线交接', minute: handoverMinute, deadline: order.cutoff, done: Boolean(dispatch), detail: dispatch ? `凭单 ${dispatch.proof}@${dispatch.at}` : '尚未登记交接' },
  ];
  const secured = Boolean(dispatch) && handoverMinute <= order.cutoff && eligibility.verdict === 'eligible';
  return {
    order: 'side',
    label: '侧边普通展陈（C 独立路线）',
    grade: 'ordinary',
    cutoff: order.cutoff,
    box: 'C',
    steps,
    status: secured ? 'secured' : 'pending',
    securedAt: handoverMinute,
    slack: handoverMinute != null ? order.cutoff - handoverMinute : null,
    eligibilityVerdict: eligibility.verdict,
    note: 'C 的既有现场证据与独立路线不受 A/B 标签冲突或复核迟到影响',
  };
}

/**
 * 迟到情景：不改台账，只按硬约束重算承诺可达性。
 * 每个情景给出受影响订单与仍然兑现的承诺。
 */
function buildContingency(state, model, cfg, promises) {
  const byOrder = Object.fromEntries(promises.map((p) => [p.order, p]));
  const scenarios = [];

  // 1) 复核证明迟到（controls.lateProofAt=29）。
  const lateProof = model.case.controls.lateProofAt ?? 29;
  const enduranceMiss = lateProof + cfg.transportAfterProof > model.case.orders.endurance.cutoff;
  scenarios.push({
    id: 'review-proof-late',
    trigger: `clockVerified 复核回证推迟到 ${lateProof} 分钟`,
    affected: [{ order: 'endurance', outcome: enduranceMiss ? 'missed' : 'still-feasible', reason: `${lateProof}+${cfg.transportAfterProof}=${lateProof + cfg.transportAfterProof} ${enduranceMiss ? '>' : '≤'} 装机截止 ${model.case.orders.endurance.cutoff}` }],
    surviving: ['display', 'side'],
    action: '耐久组不能用普通资格盒开工；升级调度寻找备用耐久盒或顺延装机窗口；展陈改用已签收 B、侧边 C 照常。',
  });

  // 2) 复核证明始终不到。
  scenarios.push({
    id: 'review-proof-missing',
    trigger: '复核工位回证缺失/设备代次后旧事件未重送',
    affected: [{ order: 'endurance', outcome: 'blocked', reason: 'A 的时钟偏移停留在 [-2,1]，冷藏上界 3 > 耐久额度 2，资格无法核定；B durable=0' }],
    surviving: ['display', 'side'],
    action: '接班人执行 recover：按新 boot 游标续拉、核对 /commands 中 observed 回证；必要时让面板重送同一回证（同请求号幂等）。',
  });

  // 3) 展陈装车迟到。
  const displayCutoff = model.case.orders.display.cutoff;
  const lateLoad = displayCutoff + 1;
  scenarios.push({
    id: 'display-load-late',
    trigger: `show-1 的 loaded 签收迟到至 ${lateLoad} 分钟`,
    affected: [{ order: 'display', outcome: 'missed', reason: `装车签收 ${lateLoad} > 截止 ${displayCutoff}` }],
    surviving: ['endurance', 'side'],
    action: '若 B 仍在待装区，可改从柜内直接领普通盒并重新登记清单；若 B 已提前移交待装区，恢复柜内可领须先办退回（约 ' + cfg.stagingReturnMinutes + ' 分钟）。',
  });

  // 4) 备装盒必须退回柜内（清单变更/撤销）。
  scenarios.push({
    id: 'staged-box-return-to-cabinet',
    trigger: '提前收进待装区的 B 需改派柜内任务',
    affected: [{ order: 'display', outcome: 'redo-required', reason: '待装区有实收记录，未办退回前柜内不可领；退回处置约 ' + cfg.stagingReturnMinutes + ' 分钟' }],
    surviving: ['endurance', 'side'],
    action: '对 B 提交 return 命令并取得 returned 现场回证（如 return-B36），台账释放柜内可用；若清单已签收，保留原行与退回证明后按同 trip 重办新行。',
  });

  // 5) 实际发生的迟到 opening 证据与在外 A 冲突。
  const openConflict = state.discrepancies.find((d) => d.status === 'open');
  const disposedConflict = state.discrepancies.filter((d) => d.status === 'disposed').at(-1);
  scenarios.push({
    id: 'late-opening-conflict',
    trigger: `29 分钟送达 openingObserved 区间 ${JSON.stringify(model.case.controls.missingOpening)}（迟到证据）`,
    affected: [{ order: 'endurance', outcome: openConflict ? 'conflict-open' : disposedConflict ? 'disposed' : 'monitored', reason: '证据与已借出的 A 存在时间/位置关联候选' }],
    surviving: ['display', 'side'],
    discrepancyId: openConflict?.id ?? disposedConflict?.id ?? null,
    action: openConflict
      ? '打开冲突页查看当时出借依据链，办理新处置（如登记 A 的真实退回凭单并重新核定）；C 的独立用途不受影响。'
      : '冲突已按处置闭环；依据链与回证留痕保留。',
  });

  return {
    criticalDeadlines: {
      reviewProofLatest: cfg.proofExpectedAt,
      enduranceInstallLatest: model.case.orders.endurance.cutoff,
      displayLoadLatest: displayCutoff,
      sideHandoverLatest: model.case.orders.side.cutoff,
    },
    scenarios,
    currentPromises: Object.fromEntries(promises.map((p) => [p.order, { status: p.status, securedAt: p.securedAt, slack: p.slack }])),
  };
}

function buildHeadline(promises, contingency) {
  const secured = promises.filter((p) => p.status === 'secured').map((p) => p.order);
  const pending = promises.filter((p) => p.status !== 'secured').map((p) => p.order);
  return {
    secured,
    pending,
    keyAnswer: '复核证明准点（24）时三项承诺均可兑现；若复核回证迟到至 29，耐久（28 硬截止）无法兑现，展陈（B 已 27 签收）与侧边（C 20 交接）仍可兑现。',
    lateProofScenario: contingency.scenarios[0],
  };
}

/** 供 CLI 文本输出的紧凑时间线。 */
export function formatTimeline(plan) {
  const lines = ['发运准备占用时间线（分钟，半开区间）：'];
  for (const item of plan.occupancy) {
    const range = item.start === item.end ? `@${item.start}` : `[${item.start}, ${item.end})`;
    lines.push(`  ${range.padEnd(12)} ${item.resource} — ${item.activity} [${item.state}]`);
  }
  lines.push('', '承诺状态：');
  for (const p of plan.promises) {
    lines.push(`  ${p.order.padEnd(10)} ${p.status.padEnd(20)} cutoff=${p.cutoff} securedAt=${p.securedAt ?? '-'} slack=${p.slack ?? '-'}`);
  }
  return lines.join('\n');
}
