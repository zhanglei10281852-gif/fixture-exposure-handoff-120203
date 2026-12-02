import { BootConflict } from './field-client.mjs';
import { narrowDrift } from './eligibility.mjs';
import { analyzeLateEvidence } from './conflict.mjs';
import { applyHandoverEffect, applyReviewProof } from './effects.mjs';

const INTERVAL_KINDS = new Set(['hotInterval', 'coldInterval', 'temperatureInterval', 'intervalReading']);
const CERT_KINDS = new Set(['ordinaryCertificate', 'durableCertificate']);
const RECEIPT_KIND_TO_HANDOVER = {
  staged: 'stage',
  loadingReceipt: 'load',
  returned: 'return',
  handedOut: 'loan',
};

/**
 * 把两台设备的事件流同步进台账。
 *  - 每设备维护 (boot, cursor)；boot 409 时把游标重建到新代次（旧游标失效），
 *    并留 gateway-generation 记录，接班人可直接调用 recover 续办。
 *  - 事件按 eventUid 幂等；回证驱动状态迁移（见 effects）。
 *  - 同时核对 GET /commands 的阶段，保证命令请求号与现场回证绑定可追。
 */
export class SyncService {
  constructor(store, model, clients = {}) {
    this.store = store;
    this.state = store.state;
    this.model = model;
    this.clients = clients;
  }

  async syncAll(keys = ['thermal', 'counter']) {
    const results = {};
    for (const key of keys) {
      results[key] = await this.syncDevice(key);
    }
    return results;
  }

  async syncDevice(key) {
    const state = this.state;
    const dstate = state.devices[key];
    const client = this.clients[key];
    const summary = { device: key, ingested: 0, receipts: [], discrepancies: [], unmatched: [], generations: [], error: null };
    if (!client) {
      summary.skipped = 'device-not-connected';
      return summary;
    }

    let info;
    try {
      info = await client.device();
    } catch (error) {
      summary.error = error.message;
      return summary;
    }
    dstate.url = client.url;
    dstate.source = info.source;
    dstate.role = info.role;
    dstate.wire = info.wire;
    dstate.tail = info.tail;
    if (dstate.boot == null) dstate.boot = info.boot;
    if (dstate.boot !== info.boot) {
      this.#recordGeneration(key, info.boot, { via: '/device' });
      dstate.boot = info.boot;
      dstate.cursor = 0;
      summary.generations.push(info.boot);
    }

    let pages = 0;
    while (pages < 100) {
      pages += 1;
      let page;
      try {
        page = await client.events({ boot: dstate.boot, after: dstate.cursor, limit: 16 });
      } catch (error) {
        if (error instanceof BootConflict) {
          this.#recordGeneration(key, error.newBoot, { via: '/events 409' });
          dstate.boot = error.newBoot;
          dstate.cursor = 0;
          summary.generations.push(error.newBoot);
          continue;
        }
        throw error;
      }
      if (page.boot && page.boot !== dstate.boot) {
        this.#recordGeneration(key, page.boot, { via: 'event page' });
        dstate.boot = page.boot;
        dstate.cursor = 0;
        continue;
      }
      for (const row of page.rows) this.#ingestRow(key, dstate.boot, row, summary);
      if (page.rows.length === 0) break;
      dstate.cursor = Math.max(dstate.cursor, page.rows[page.rows.length - 1].seq);
      if (page.rows.length < 16) break;
    }

    await this.#reconcileCommands(key, summary);
    state.syncMeta.lastSyncAt[key] = new Date().toISOString();
    return summary;
  }

  #recordGeneration(key, boot, extra = {}) {
    const dstate = this.state.devices[key];
    if (dstate.generations.some((g) => g.boot === boot)) return;
    const record = { boot, at: new Date().toISOString(), ...extra };
    dstate.generations.push(record);
    this.store.journal('gateway-generation', `${key} 设备进入新 boot=${boot}，旧事件游标失效并已重建`, { device: key, boot });
  }

  /** 演练面板在触发 reboot 时可先登记带营业分钟的代次。 */
  noteGatewayRestart(key, { boot = null, minute = null } = {}) {
    const dstate = this.state.devices[key];
    const resolvedBoot = boot ?? (dstate.boot + 1);
    if (!dstate.generations.some((g) => g.boot === resolvedBoot)) {
      dstate.generations.push({ boot: resolvedBoot, at: new Date().toISOString(), businessMinute: minute, via: 'panel/reboot' });
    }
    this.store.journal('gateway-restart', `${key} 网关换代（营业分钟 ${minute ?? '?'}），复核跨代续办`, {
      device: key, boot: resolvedBoot, minute,
    });
  }

  #ingestRow(key, boot, row, summary) {
    const uid = `${key}:boot${boot}:seq${row.seq}:${row.key}`;
    if (this.state.evidenceIndex[uid]) return;
    const evidence = {
      id: `ev-${this.state.evidence.length + 1}-${row.key}`,
      uid,
      device: key,
      source: this.state.devices[key].source,
      boot,
      seq: row.seq,
      key: row.key,
      minute: row.minute,
      kind: row.kind,
      payload: structuredClone(row.payload ?? {}),
      ingestedAt: new Date().toISOString(),
    };
    this.state.evidence.push(evidence);
    this.state.evidenceIndex[uid] = evidence.id;
    this.store.journal('field-event', `收到 ${key} 事件 ${row.key}（${row.kind}@${row.minute}）`, {
      evidenceId: evidence.id, device: key, boot, seq: row.seq, key: row.key, kind: row.kind,
    });
    summary.ingested += 1;
    this.#applySemantics(evidence, summary);
  }

  #applySemantics(evidence, summary) {
    const state = this.state;
    const payload = evidence.payload ?? {};

    if (CERT_KINDS.has(evidence.kind) && payload.serial) {
      const existing = state.certificates.find((c) => c.proof === payload.proof && c.box === payload.serial);
      if (!existing) {
        state.certificates.push({
          id: `cert-${evidence.id}`,
          box: payload.serial,
          grade: payload.grade ?? 'ordinary',
          proof: payload.proof,
          label: payload.label ?? null,
          source: 'device',
          minute: evidence.minute,
          evidenceId: evidence.id,
        });
        this.store.journal('certificate-received', `${payload.serial} 的 ${payload.grade} 证据 ${payload.proof} 生效`, { evidenceId: evidence.id });
        summary.receipts.push({ type: 'certificate', box: payload.serial, proof: payload.proof });
      }
      return;
    }

    if (INTERVAL_KINDS.has(evidence.kind)) {
      this.#linkIntervalReading(evidence);
      return;
    }

    if (evidence.kind === 'clockVerified') {
      this.#applyClockVerified(evidence, summary);
      return;
    }

    if (RECEIPT_KIND_TO_HANDOVER[evidence.kind]) {
      this.#applyCounterReceipt(evidence, summary);
      return;
    }

    if (evidence.kind === 'openingObserved') {
      const { discrepancy } = analyzeLateEvidence(state, this.model, evidence);
      if (discrepancy) summary.discrepancies.push(discrepancy.id);
      this.store.journal('late-evidence', `迟到观察 ${evidence.key} 已做冲突关联分析`, {
        evidenceId: evidence.id, discrepancyId: discrepancy?.id ?? null,
      });
      return;
    }
    // 未知种类只留证据，不阻断同步。
  }

  #linkIntervalReading(evidence) {
    const payload = evidence.payload ?? {};
    const readings = this.state.readings;
    let reading = null;
    if (Array.isArray(payload.boxLocal)) {
      reading = readings.find(
        (r) => !r.linkedEvidenceId
          && r.boot === payload.readingBoot
          && r.at === payload.zone
          && JSON.stringify(r.local) === JSON.stringify(payload.boxLocal),
      );
    }
    if (!reading && payload.box && Array.isArray(payload.boxLocal)) {
      reading = readings.find((r) => r.box === payload.box && JSON.stringify(r.local) === JSON.stringify(payload.boxLocal));
    }
    if (!reading && payload.box) {
      reading = {
        id: `seed-reading-${payload.box}-${readings.length + 1}`,
        box: payload.box,
        boot: payload.readingBoot ?? 'bootA',
        local: structuredClone(payload.boxLocal ?? payload.span ?? [0, 0]),
        at: payload.zone ?? this.state.boxes[payload.box]?.planLocation ?? 'unknown',
        origin: 'device',
        linkedEvidenceId: null,
      };
      readings.push(reading);
    }
    if (reading) {
      reading.linkedEvidenceId = evidence.id;
      evidence.linkedReadingId = reading.id;
      this.store.journal('reading-linked', `温区事件 ${evidence.key} 关联到盒 ${reading.box} 的装入段 ${reading.at}`, { readingId: reading.id });
    }
  }

  #applyClockVerified(evidence, summary) {
    const payload = evidence.payload ?? {};
    const review = this.state.reviews.find(
      (r) => r.commandId && payload.command && r.commandId === payload.command,
    ) ?? this.state.reviews.find((r) => r.box === payload.box && r.status !== 'confirmed')
      ?? this.state.reviews.find((r) => r.status !== 'confirmed');
    if (!review) {
      summary.unmatched.push({ kind: 'clockVerified', key: evidence.key, reason: '没有匹配的复核预约' });
      return;
    }
    if (review.status === 'confirmed' && review.proof?.receiptKey === evidence.key) return;
    const result = applyReviewProof(this.state, review, evidence, narrowDrift);
    this.store.journal('review-confirmed', `复核 ${review.id} 凭 ${evidence.key}/${payload.proof} 确认，偏移收窄为 ${JSON.stringify(result.after)}`, {
      reviewId: review.id, evidenceId: evidence.id, driftBefore: result.before, driftAfter: result.after,
    });
    summary.receipts.push({ type: 'review-confirmed', id: review.id, box: review.box, proof: payload.proof, offset: payload.offset });
  }

  #applyCounterReceipt(evidence, summary) {
    const payload = evidence.payload ?? {};
    const kind = RECEIPT_KIND_TO_HANDOVER[evidence.kind];
    let handover = this.state.handovers.find(
      (h) => h.kind === kind && h.commandId && payload.command && h.commandId === payload.command,
    );
    if (!handover) {
      handover = [...this.state.handovers].reverse().find(
        (h) => h.kind === kind && h.box === payload.serial && h.status !== 'applied',
      );
    }
    if (!handover) {
      summary.unmatched.push({ kind: evidence.kind, key: evidence.key, reason: `没有匹配的 ${kind} 交接命令` });
      return;
    }
    if (handover.status === 'applied' && handover.receipt?.key === evidence.key) return;
    const effects = applyHandoverEffect(this.state, handover, {
      key: evidence.key,
      proof: payload.proof ?? null,
      minute: evidence.minute,
      payload,
      evidenceId: evidence.id,
    });
    this.store.journal(`handover-${kind}-receipt`, `${kind} 回证 ${evidence.key} 生效：${effects.join('；')}`, {
      handoverId: handover.id, evidenceId: evidence.id, effects,
    });
    summary.receipts.push({ type: kind, id: handover.id, box: handover.box, key: evidence.key, proof: payload.proof });
  }

  async #reconcileCommands(key, summary) {
    const client = this.clients[key];
    if (!client) return;
    let records;
    try {
      records = await client.listCommands();
    } catch (error) {
      summary.error = summary.error ?? `GET /commands 失败：${error.message}`;
      return;
    }
    const byId = new Map(records.map((record) => [record.id, record]));
    const actions = [
      ...this.state.reviews.filter((r) => r.device === key).map((r) => ({ action: r, type: 'review' })),
      ...this.state.handovers.filter((h) => h.device === key).map((h) => ({ action: h, type: 'handover' })),
    ];
    summary.missingCommands = [];
    for (const { action, type } of actions) {
      const record = byId.get(action.commandId);
      if (!record) {
        summary.missingCommands.push({ type, id: action.id, commandId: action.commandId });
        continue;
      }
      action.commandPhase = record.phase;
      action.commandReceiptKey = record.receipt ?? null;
      if (record.phase === 'observed' && record.receipt && action.status !== 'applied' && type === 'review') {
        // 事件页可能已在本页处理；若仍未确认，留待下一次 sync 的事件匹配。
        summary.pendingObserved = summary.pendingObserved ?? [];
        summary.pendingObserved.push({ type, commandId: action.commandId, receipt: record.receipt });
      }
    }
    summary.deviceCommands = records.map((r) => ({ id: r.id, verb: r.verb, subject: r.subject, phase: r.phase, receipt: r.receipt }));
  }
}
