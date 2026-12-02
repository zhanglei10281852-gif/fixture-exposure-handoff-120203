import { applyLoaded, applyReturn, applyStaging } from './dispatch.mjs';

/**
 * 把“真正的现场回证”落实为台账状态迁移。
 * 同步到设备事件与值班登记凭单两条路径共用本函数，保证状态只在回证后生效。
 */
export function applyHandoverEffect(state, handover, receipt) {
  const payload = receipt.payload ?? {};
  const serial = payload.serial ?? handover.box;
  const box = state.boxes[serial];
  if (!box) throw new Error(`回证涉及未知盒子 ${serial}`);

  const effects = [];
  handover.status = 'applied';
  handover.appliedAt = new Date().toISOString();
  handover.slip = Boolean(receipt.slip);
  handover.receipt = receipt.slip
    ? { key: null, proof: receipt.proof ?? null, minute: receipt.minute ?? handover.at ?? null, slip: true }
    : {
        key: receipt.key,
        proof: receipt.proof ?? null,
        minute: receipt.minute ?? null,
        payload: receipt.payload ?? null,
        evidenceId: receipt.evidenceId ?? null,
      };

  const trip = handover.trip ?? payload.trip ?? null;
  const order = handover.order ?? payload.order ?? null;

  switch (handover.kind) {
    case 'stage':
      box.status = 'staged';
      box.currentTrip = trip;
      applyStaging(state, { trip, boxSerial: serial, proof: receipt.proof, minute: receipt.minute });
      effects.push(`盒 ${serial} → staged（待装区），清单 ${trip ?? '-'} 行登记备装回证`);
      break;
    case 'load':
      box.status = 'loaded';
      box.currentTrip = trip;
      applyLoaded(state, { trip, order, boxSerial: serial, proof: receipt.proof, minute: receipt.minute });
      effects.push(`盒 ${serial} → loaded（车次 ${trip} 签收 ${receipt.proof ?? receipt.key}），交接簿生效`);
      break;
    case 'return':
      box.status = 'returned';
      box.currentOrder = null;
      box.currentTrip = null;
      if (trip) applyReturn(state, { trip, boxSerial: serial, proof: receipt.proof ?? receipt.key, minute: receipt.minute });
      effects.push(`盒 ${serial} → returned（${receipt.slip ? '凭单' : '回证'} ${receipt.proof ?? receipt.key}），恢复柜内可领`);
      break;
    case 'loan':
      box.status = 'loaned';
      box.currentOrder = order;
      box.currentTrip = null;
      effects.push(`盒 ${serial} → loaned（订单 ${order ?? '-'}，回证 ${receipt.key ?? receipt.proof}）`);
      break;
    case 'dispatch':
      box.status = 'handed-over';
      box.currentOrder = order;
      box.currentTrip = trip;
      effects.push(`盒 ${serial} → handed-over（独立路线 ${order ?? '-'}，凭单 ${receipt.proof}）`);
      break;
    default:
      effects.push(`盒 ${serial} 的 ${handover.kind} 回证已入账`);
  }
  return effects;
}

/** 复核工位确认回证：收窄时钟漂移并把 review 置为 confirmed。 */
export function applyReviewProof(state, review, evidence, narrowDriftFn) {
  const payload = evidence.payload ?? {};
  const boot = payload.readingBoot ?? review.bootLabel ?? 'bootA';
  const beforeDrifts = structuredClone(state.drifts);
  const { before, after } = narrowDriftFn(state, boot, payload.offset ?? [0, 0], {
    proof: payload.proof ?? evidence.key,
    receiptKey: evidence.key,
    at: evidence.minute,
    evidenceId: evidence.id,
    device: evidence.device,
  });
  review.status = 'confirmed';
  review.confirmedAt = evidence.minute;
  review.bootLabel = boot;
  review.driftBefore = before;
  review.driftAfter = after;
  review.driftBeforeSnapshot = beforeDrifts;
  review.proof = {
    offset: payload.offset ?? null,
    narrowed: after,
    proof: payload.proof ?? evidence.key,
    receiptKey: evidence.key,
    at: evidence.minute,
    evidenceId: evidence.id,
  };
  review.history ??= [];
  review.history.push({ at: new Date().toISOString(), action: 'receipt-observed', receiptKey: evidence.key, minute: evidence.minute });
  return { boot, before, after, proof: review.proof };
}
