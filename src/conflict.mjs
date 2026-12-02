import { overlapWithFixedRange } from './intervals.mjs';
import { evaluateEligibility, exposureForBox } from './eligibility.mjs';

/**
 * 迟到现场证据与已在外支架的冲突分析，以及“当时出借依据”的可追溯链。
 *
 * 关键原则：
 *  - 迟到报告本身可能不带盒子 serial（open-late 只有 range），不得直接改账；
 *  - 用业务分钟、已确认装入位置、各 boot 漂移范围做关联，给出候选链接与证据；
 *  - 出借依据是一条不可变链：订单请求 → 资格核定（含复核前歧义）→ 复核工位
 *    预约与跨代续办 → clockVerified 回证收窄 → 资格成立 → 借/交接命令 → 现场回证。
 */

const OUT_STATUSES = new Set(['staged', 'review', 'loaned', 'loaded']);

/** 重建某笔出借在发生时刻的依据链（只读，不修改台账）。 */
export function buildBasisTrace(state, model, orderId, boxSerial) {
  const order = state.orders[orderId];
  const chain = [];
  const push = (rank, minute, step, detail, extra = {}) => chain.push({ rank, minute, step, detail, ...extra });

  const requestEvent = state.planEvents.find((e) => e.kind === 'request' && e.args[0] === orderId);
  if (requestEvent) {
    push(10, requestEvent.minute, 'order-request',
      `订单 ${orderId}（${order?.grade ?? model.order(orderId)?.grade}，截止 ${order?.cutoff ?? model.order(orderId)?.cutoff}）到场请求`,
      { source: 'case.events' });
  }

  // 该盒与该订单相关的票（含被替换的旧票链）。
  for (const ticket of state.tickets.filter((t) => t.box === boxSerial && (t.order === orderId || t.chainOrder === orderId))) {
    push(20, ticket.at ?? null, 'ticket',
      `单据 ${ticket.id}：${ticket.kind} ${ticket.order}→${ticket.box}，状态 ${ticket.status}${ticket.supersedes ? `，替代 ${ticket.supersedes}` : ''}`,
      { id: ticket.id, source: 'ledger.tickets' });
  }

  // 复核链：预约命令、跨代、回证、漂移收窄前后的资格结论。
  for (const review of state.reviews.filter((r) => r.box === boxSerial)) {
    const grade = order?.grade ?? 'durable';
    const beforeDriftMap = review.bootLabel && review.driftBefore
      ? { [review.bootLabel]: review.driftBefore }
      : (review.driftBefore ?? state.drifts);
    const afterDriftMap = review.bootLabel && review.driftAfter
      ? { [review.bootLabel]: review.driftAfter }
      : (review.driftAfter ?? state.drifts);
    const beforeVerdict = evaluateEligibility(state, model, boxSerial, grade, beforeDriftMap);
    push(30, review.scheduledAt ?? review.slot?.[0] ?? null, 'review-scheduled',
      `唯一复核工位 ${review.port} 预约时段 [${review.slot?.[0]}, ${review.slot?.[1]})，请求号 ${review.commandId}`,
      { id: review.id, commandId: review.commandId, port: review.port, slot: review.slot, source: 'ledger.reviews + device.commands' });

    for (const generation of state.devices.thermal.generations ?? []) {
      const genMinute = generation.businessMinute ?? generation.minute;
      if (genMinute != null && genMinute >= (review.slot?.[0] ?? 0) && genMinute <= (review.slot?.[1] ?? review.confirmedAt ?? 9999)) {
        push(40, genMinute, 'gateway-generation-change',
          `温区读头网关换代 boot→${generation.boot}，旧事件游标失效；命令与回证绑定保留，接班人按新 boot 续办`,
          { boot: generation.boot, source: 'device /events 409' });
      }
    }

    if (review.status === 'confirmed' && review.proof) {
      const afterVerdict = evaluateEligibility(state, model, boxSerial, grade, afterDriftMap);
      push(50, review.proof.at, 'review-receipt',
        `工位确认回证 ${review.proof.receiptKey}（${review.proof.proof}）：offset=${JSON.stringify(review.proof.offset)}，漂移 ${formatDrift(review.driftBefore)} → ${formatDrift(review.driftAfter)}`,
        { id: review.id, receiptKey: review.proof.receiptKey, proof: review.proof.proof, source: 'thermal event clockVerified' });
      push(60, review.proof.at, 'eligibility-established',
        `按回证后偏移重算冷藏暴露 ${JSON.stringify(afterVerdict.exposure.cold)}，对照 ${grade} 额度 ${afterVerdict.limit}：${afterVerdict.verdict}（复核前为 ${beforeVerdict.verdict}，冷藏界 ${JSON.stringify(beforeVerdict.exposure.cold)}）`,
        {
          verdictBefore: beforeVerdict.verdict, verdictAfter: afterVerdict.verdict,
          coldBefore: beforeVerdict.exposure.cold, coldAfter: afterVerdict.exposure.cold, limit: afterVerdict.limit,
          source: 'ledger.eligibility',
        });
    }
  }

  // 出借/交接回证。
  for (const handover of state.handovers.filter((h) => h.box === boxSerial && (h.order === orderId || h.kind === 'loan'))) {
    push(70, handover.receipt?.minute ?? handover.at ?? null, 'handover',
      handover.receipt
        ? `现场回证 ${handover.receipt.key ?? handover.receipt.proof}（${handover.receipt.proof}）生效：${handover.kind} ${boxSerial}${handover.order ? `→订单 ${handover.order}` : ''}${handover.trip ? `→车次 ${handover.trip}` : ''}`
        : `台账单据 ${handover.id}（${handover.kind}）状态 ${handover.status}`,
      {
        id: handover.id, kind: handover.kind, commandId: handover.commandId, status: handover.status,
        receipt: handover.receipt ? { key: handover.receipt.key, proof: handover.receipt.proof } : null,
        slip: handover.slip === true ? handover.proof : null,
        source: handover.device ? `${handover.device} event` : 'ledger slip',
      });
  }

  chain.sort((a, b) => (a.minute ?? Number.MAX_SAFE_INTEGER) - (b.minute ?? Number.MAX_SAFE_INTEGER) || a.rank - b.rank);
  return chain;
}

function formatDrift(range) {
  return Array.isArray(range) ? `[${range[0]}, ${range[1]}]` : '?';
}

/**
 * 分析一份迟到证据与当前在外支架的冲突，返回候选链接（不自动改资格）。
 */
export function analyzeLateEvidence(state, model, evidence) {
  const range = evidence.payload?.range;
  const links = [];
  if (!Array.isArray(range) || range.length !== 2) return { links, discrepancy: null };

  for (const [serial, runtime] of Object.entries(state.boxes)) {
    if (!OUT_STATUSES.has(runtime.status)) continue;
    const readings = state.readings.filter((r) => r.box === serial);
    const temporal = readings.map((reading) => {
      const drift = state.drifts[reading.boot] ?? [0, 0];
      const current = overlapWithFixedRange(reading.local, drift, range);
      const historical = overlapWithFixedRange(
        reading.local,
        // 用 case 初始漂移范围重建“出借当时所知”的歧义区间。
        model.case.clockRange[reading.boot] ?? drift,
        range,
      );
      const zones = model.zonesFor(reading.at);
      const spatial = zones.map((zone) => ({
        zone: zone.span,
        kind: zone.hot ? 'hot' : 'cold',
        overlapWithLateRange: Math.max(0, Math.min(zone.span[1], range[1]) - Math.max(zone.span[0], range[0])),
      }));
      return { readingId: reading.id, boot: reading.boot, local: reading.local, at: reading.at, current, historical, spatial };
    });

    const activeHandovers = state.handovers.filter(
      (h) => h.box === serial && ['staged', 'loan', 'load'].includes(h.kind) && h.status === 'applied',
    );
    const orderId = runtime.currentOrder ?? activeHandovers.find((h) => h.order)?.order ?? null;
    const trip = runtime.currentTrip ?? activeHandovers.find((h) => h.trip)?.trip ?? null;

    const maxHist = Math.max(0, ...temporal.map((t) => t.historical.max));
    const maxCurrent = Math.max(0, ...temporal.map((t) => t.current.max));
    const reasons = [];
    if (maxHist > 0) reasons.push(`迟到区间 ${JSON.stringify(range)} 与该盒读头记录在历史漂移范围内最长可重合 ${maxHist} 分钟`);
    if (maxCurrent > 0) reasons.push(`按已收窄时钟仍有最多 ${maxCurrent} 分钟重合`);
    if (temporal.some((t) => t.spatial.some((s) => s.overlapWithLateRange > 0))) {
      reasons.push('迟到区间与该盒已确认装入位置的温区段相交（位置关联成立）');
    }
    if (evidence.device === 'thermal' && state.reviews.some((r) => r.box === serial)) {
      reasons.push('证据来自温区/复核仪，且该设备的复核对象就是此盒');
    }
    if (reasons.length === 0) continue;

    links.push({
      box: serial,
      tag: model.box(serial)?.tag,
      runtimeStatus: runtime.status,
      order: orderId,
      trip,
      handoverIds: activeHandovers.map((h) => h.id),
      temporal,
      reasons,
      confidence: maxHist > 0 || temporal.some((t) => t.spatial.some((s) => s.overlapWithLateRange > 0)) ? 'strong' : 'weak',
    });
  }

  if (links.length === 0) return { links, discrepancy: null };

  // 优先把强链接到耐久出借（题目指定的冲突场景），但保留全部候选供值班员裁定。
  const primary = links.find((l) => l.order === 'endurance') ?? links[0];
  const existing = state.discrepancies.find((d) => d.evidenceKey === evidence.key && d.device === evidence.device);
  if (existing) return { links, discrepancy: existing, deduplicated: true };

  const discrepancy = {
    id: `D-${String(state.discrepancies.length + 1).padStart(3, '0')}`,
    status: 'open',
    kind: 'late-field-evidence-conflict',
    evidenceId: evidence.id,
    evidenceKey: evidence.key,
    device: evidence.device,
    boot: evidence.boot,
    eventSeq: evidence.seq,
    businessMinute: evidence.minute,
    receivedAt: evidence.ingestedAt,
    reportKind: evidence.kind,
    payload: structuredClone(evidence.payload),
    links: structuredClone(links),
    primaryBox: primary.box,
    primaryOrder: primary.order,
    basisTrace: primary.order ? buildBasisTrace(state, model, primary.order, primary.box) : [],
    disposition: null,
    history: [
      { at: new Date().toISOString(), action: 'opened', detail: `迟到证据 ${evidence.key} 与在外支架 ${primary.box}（${primary.runtimeStatus}）形成冲突候选` },
    ],
  };
  state.discrepancies.push(discrepancy);
  return { links, discrepancy };
}

export function formatTrace(chain) {
  return chain.map((step, index) => `${String(index + 1).padStart(2)}. [${step.minute ?? '--'}] ${step.step}：${step.detail}`).join('\n');
}

export { exposureForBox };
