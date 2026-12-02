import { LedgerStore, ensurePriorList } from './store.mjs';
import { loadCaseModel } from './case-model.mjs';
import { FieldDevice } from './field-client.mjs';
import { SyncService } from './sync.mjs';
import { evaluateEligibility } from './eligibility.mjs';
import { analyzeLateEvidence, buildBasisTrace } from './conflict.mjs';
import {
  addListRow, ensureTripBook, findActiveRow, tripView,
} from './dispatch.mjs';
import { buildPlan } from './planning.mjs';
import { BusinessError, newId } from './util.mjs';

// 已经通过某类交接实际在外、不能再发起冲突交接的状态（review 完成后可借出）。
const ACTIVELY_OUT_STATUSES = new Set(['staged', 'loaned', 'loaded']);

export class LedgerApp {
  constructor({ store, model, clients = {} }) {
    this.store = store;
    this.state = store.state;
    this.model = model;
    this.clients = clients;
    this.syncService = new SyncService(store, model, clients);
  }

  /** 全新台账（或打开已有目录），可同时登记两台设备 URL。 */
  static async create({ stateDir, inputDir, thermalUrl = null, counterUrl = null } = {}) {
    if (!stateDir) throw new Error('需要 --state 台账目录');
    const model = await loadCaseModel({ inputDir });
    const store = await LedgerStore.open(stateDir, model);
    ensurePriorList(store.state, model.consumer);
    const app = new LedgerApp({ store, model });
    if (thermalUrl) await app.connect('thermal', thermalUrl);
    if (counterUrl) await app.connect('counter', counterUrl);
    await store.persist();
    return app;
  }

  /** 接班人用同一 stateDir 打开既有台账（设备 URL 已持久化）。 */
  static async open(stateDir) {
    const store = await LedgerStore.open(stateDir);
    const inputs = store.state.inputs ?? {};
    const model = await loadCaseModel({
      inputDir: inputs.inputDir,
      caseFile: inputs.casePath,
      consumerFile: inputs.consumerPath,
    });
    const clients = {};
    for (const key of ['thermal', 'counter']) {
      const url = store.state.devices[key]?.url;
      if (url) clients[key] = new FieldDevice(url, { key });
    }
    return new LedgerApp({ store, model, clients });
  }

  async save() {
    await this.store.persist();
  }

  device(key) {
    return this.clients[key] ?? null;
  }

  async connect(key, url) {
    if (!['thermal', 'counter'].includes(key)) throw new Error('设备键只能是 thermal / counter');
    const client = new FieldDevice(url, { key });
    const info = await client.device();
    this.clients[key] = client;
    const dstate = this.state.devices[key];
    Object.assign(dstate, {
      url: client.url,
      source: info.source,
      role: info.role,
      wire: info.wire,
      tail: info.tail,
      boot: dstate.boot ?? info.boot,
    });
    this.store.journal('device-connected', `${key} 设备已连接 ${client.url}（${info.role}，boot=${info.boot}）`, { url: client.url });
    await this.save();
    return info;
  }

  /** 拉取两台设备事件并落实回证。 */
  async sync(keys = ['thermal', 'counter']) {
    const result = await this.syncService.syncAll(keys);
    await this.save();
    return result;
  }

  /**
   * 接班人恢复：同步游标/回证、补提交缺失命令、汇总未结束事项。
   * 复核跨网关换代后，命令记录在设备侧保留，这里保证台账与设备一致并继续。
   */
  async recover() {
    const syncResult = await this.sync();
    const resubmitted = [];
    for (const key of ['thermal', 'counter']) {
      const client = this.clients[key];
      if (!client) continue;
      const summary = syncResult[key];
      for (const missing of summary?.missingCommands ?? []) {
        const action = missing.type === 'review'
          ? this.state.reviews.find((r) => r.id === missing.id)
          : this.state.handovers.find((h) => h.id === missing.id);
        if (!action) continue;
        const verb = missing.type === 'review' ? 'review' : action.kind;
        const subject = missing.type === 'review' ? action.box : action.box;
        const result = await client.submitCommand({ id: action.commandId, verb, subject });
        action.commandPhase = result.record.phase;
        resubmitted.push({ device: key, commandId: action.commandId, outcome: result.outcome });
      }
    }
    if (resubmitted.length) await this.sync();

    const unfinishedReviews = this.state.reviews
      .filter((r) => r.status !== 'confirmed' && r.status !== 'cancelled')
      .map((r) => ({ id: r.id, box: r.box, commandId: r.commandId, status: r.status, slot: r.slot }));
    const pendingHandovers = this.state.handovers
      .filter((h) => h.status === 'commanded')
      .map((h) => ({ id: h.id, kind: h.kind, box: h.box, commandId: h.commandId, device: h.device }));
    const openDiscrepancies = this.state.discrepancies.filter((d) => d.status === 'open').map((d) => ({
      id: d.id, evidenceKey: d.evidenceKey, primaryBox: d.primaryBox,
    }));
    await this.save();
    return { sync: syncResult, resubmitted, unfinishedReviews, pendingHandovers, openDiscrepancies };
  }

  noteGatewayRestart(key, payload) {
    this.syncService.noteGatewayRestart(key, payload);
    return this.save();
  }

  tripForOrder(orderId) {
    const book = Object.values(this.state.lists).find((list) => list.order === orderId);
    if (book) return book.trip;
    if (this.model.consumer.prior?.order === orderId) return this.model.consumer.prior.trip;
    return null;
  }

  /**
   * 盒级占用核对：已在外（staged/loaned/loaded）、在复核工位、或被另一订单
   * 有效票占用时不能再派给新用途。staged 要恢复柜内可领必须先办真实退回。
   */
  assertBoxAvailable(boxSerial, orderId, { allowReview = false } = {}) {
    const runtime = this.state.boxes[boxSerial];
    if (!runtime) throw new BusinessError('UNKNOWN_BOX', `未知盒 ${boxSerial}`);
    if (ACTIVELY_OUT_STATUSES.has(runtime.status)) {
      throw new BusinessError('BOX_NOT_AVAILABLE',
        `盒 ${boxSerial} 当前状态 ${runtime.status}${runtime.currentOrder ? `（${runtime.currentOrder}）` : ''}；需先办真实退回/交接闭环才能再派`,
        { box: boxSerial, status: runtime.status });
    }
    if (runtime.status === 'review' && !allowReview) {
      throw new BusinessError('BOX_AT_REVIEW', `盒 ${boxSerial} 正在复核工位，复核回证前不能改派`);
    }
    if (runtime.status === 'reserved' && runtime.currentOrder && runtime.currentOrder !== orderId) {
      throw new BusinessError('BOX_DOUBLE_BOOKED',
        `盒 ${boxSerial} 已有订单 ${runtime.currentOrder} 的有效票；两张票不能同时占用同一实体盒`,
        { box: boxSerial, occupiedBy: runtime.currentOrder });
    }
    if (runtime.status === 'handed-over') {
      throw new BusinessError('BOX_NOT_AVAILABLE', `盒 ${boxSerial} 已按独立路线交接（${runtime.currentOrder ?? ''}）`);
    }
  }

  /** 预约：按用途等级把订单订到具体实体盒（早班 9 分钟给展示订 A）。 */
  async reserve({ orderId, box, at = null, id = null, note = null }) {
    const order = this.state.orders[orderId] ?? this.model.case.orders[orderId];
    if (!order) throw new BusinessError('UNKNOWN_ORDER', `未知订单 ${orderId}`);
    if (!this.state.boxes[box]) throw new BusinessError('UNKNOWN_BOX', `未知盒 ${box}`);
    const active = this.state.tickets.find((t) => t.order === orderId && t.status === 'active');
    if (active) {
      throw new BusinessError('ORDER_ALREADY_RESERVED', `订单 ${orderId} 已有有效票 ${active.id}（${active.box}）；换盒请用 swap`, { ticketId: active.id });
    }
    this.assertBoxAvailable(box, orderId);
    const qualification = evaluateEligibility(this.state, this.model, box, order.grade);
    if (qualification.verdict === 'ineligible' || qualification.verdict === 'unrated') {
      throw new BusinessError('RESERVE_NOT_QUALIFIED', `盒 ${box} 对 ${order.grade} 资格为 ${qualification.verdict}：${qualification.reasons.join('；')}`, { qualification });
    }
    const ticket = {
      id: id ?? `T-${orderId}-${box}-${this.state.tickets.length + 1}`,
      kind: 'reserve',
      order: orderId,
      grade: order.grade,
      box,
      status: 'active',
      at,
      note,
      chainId: null,
      qualificationAtReserve: { verdict: qualification.verdict, reasons: qualification.reasons },
      createdAt: new Date().toISOString(),
    };
    if (this.state.tickets.some((t) => t.id === ticket.id)) {
      throw new BusinessError('TICKET_ID_EXISTS', `票号 ${ticket.id} 已存在`);
    }
    this.state.tickets.push(ticket);
    this.state.orders[orderId].status = 'reserved';
    this.state.orders[orderId].box = box;
    this.state.orders[orderId].ticketId = ticket.id;
    this.state.boxes[box].status = 'reserved';
    this.state.boxes[box].currentOrder = orderId;
    this.store.journal('reserve', `预约 ${orderId}（${order.grade}）→ 盒 ${box}${at != null ? ` @${at}` : ''}`, {
      ticketId: ticket.id, qualification: qualification.verdict, warnings: qualification.verdict === 'ambiguous' ? qualification.reasons : [],
    });
    await this.save();
    return { ticket, qualification };
  }

  /**
   * 承诺后换盒（展陈授权交接前替换）。
   * 旧票与新票在同一原子变更里切换，保证两张票不会同时有效；
   * 若旧盒清单已签收且没有真实退回证明，拒绝并要求先办 return + 重办。
   */
  async swap({ orderId, fromBox, toBox, at = null, reason = null, id = null }) {
    const orderSpec = this.model.case.orders[orderId];
    if (!orderSpec) throw new BusinessError('UNKNOWN_ORDER', `未知订单 ${orderId}`);
    if (!orderSpec.substitutionAllowed) {
      throw new BusinessError('SUBSTITUTION_NOT_AUTHORIZED', `订单 ${orderId}（${orderSpec.grade}）不允许承诺后替换；普通资格盒不能顶替耐久长试`, { order: orderSpec });
    }
    const oldTicket = this.state.tickets.find(
      (t) => t.order === orderId && t.box === fromBox && t.status === 'active',
    );
    if (!oldTicket) {
      throw new BusinessError('NO_ACTIVE_TICKET', `订单 ${orderId} 没有盒 ${fromBox} 的有效票，无法换出`);
    }
    if (!this.state.boxes[toBox]) throw new BusinessError('UNKNOWN_BOX', `未知盒 ${toBox}`);
    this.assertBoxAvailable(toBox, orderId);
    const targetQualification = evaluateEligibility(this.state, this.model, toBox, orderSpec.grade);
    if (targetQualification.verdict !== 'eligible') {
      throw new BusinessError('SWAP_TARGET_NOT_QUALIFIED', `替换盒 ${toBox} 对 ${orderSpec.grade} 未核定合格（${targetQualification.verdict}）：${targetQualification.reasons.join('；')}`, {
        qualification: targetQualification,
      });
    }

    const trip = this.tripForOrder(orderId);
    if (trip && this.state.lists[trip]) {
      const signedActive = this.state.lists[trip].rows.find(
        (row) => row.boxSerial === fromBox && row.loadedProof && !row.returnProof && row.status !== 'superseded',
      );
      if (signedActive) {
        throw new BusinessError('LIST_SIGNED_NEEDS_REAL_RETURN',
          `车次 ${trip} 的清单已签收 ${fromBox}（${signedActive.loadedProof}）；替换必须先办真实退回（return 回证）并重办，两张票不能同时有效`,
          { trip, rowId: signedActive.id, loadedProof: signedActive.loadedProof });
      }
    }

    const chainId = oldTicket.chainId ?? oldTicket.id;
    oldTicket.status = 'superseded';
    oldTicket.supersededAt = new Date().toISOString();
    const newTicket = {
      id: id ?? `T-${orderId}-${toBox}-R${this.state.tickets.filter((t) => t.chainId === chainId || t.id === chainId).length + 1}`,
      kind: 'replacement',
      order: orderId,
      grade: orderSpec.grade,
      box: toBox,
      status: 'active',
      at,
      reason,
      supersedes: oldTicket.id,
      chainId,
      createdAt: new Date().toISOString(),
    };
    this.state.tickets.push(newTicket);
    oldTicket.supersededBy = newTicket.id;
    this.state.orders[orderId].box = toBox;
    this.state.orders[orderId].ticketId = newTicket.id;

    // 释放旧盒的预约占用（它可能转往其他用途，如 A→耐久复核链）。
    if (this.state.boxes[fromBox].currentOrder === orderId && this.state.boxes[fromBox].status === 'reserved') {
      this.state.boxes[fromBox].status = 'at-location';
      this.state.boxes[fromBox].currentOrder = null;
    }
    this.state.boxes[toBox].status = 'reserved';
    this.state.boxes[toBox].currentOrder = orderId;

    let listRow = null;
    if (trip) {
      const book = ensureTripBook(this.state, { trip, order: orderId });
      listRow = findActiveRow(book, toBox);
      if (!listRow) {
        // 签收后退回再换盒：保留原行与退回证明，追加同 trip 的替换行并互链。
        const oldListRow = [...book.rows].reverse()
          .find((row) => row.boxSerial === fromBox && row.loadedProof && row.returnProof);
        listRow = addListRow(this.state, {
          trip, order: orderId, boxSerial: toBox,
          role: oldListRow ? 'replacement' : 'primary',
          note: oldListRow
            ? `签收后真实退回（${oldListRow.returnProof}）并重办：原行 ${oldListRow.id} 保留；${reason ?? '授权替换'}`
            : `交接前替换：原票 ${oldTicket.id}（${fromBox}）已失效；${reason ?? '授权替换'}`,
        });
        if (oldListRow) {
          listRow.linkedRowId = oldListRow.id;
          oldListRow.linkedRowId = listRow.id;
          oldListRow.status = 'superseded';
        }
      }
    }
    this.store.journal('swap', `换盒 ${orderId}：${fromBox} 票 ${oldTicket.id} 失效 → ${toBox} 票 ${newTicket.id} 生效`, {
      oldTicketId: oldTicket.id, newTicketId: newTicket.id, trip, listRowId: listRow?.id ?? null,
    });
    await this.save();
    return { oldTicket, newTicket, listRow, qualification: targetQualification };
  }

  /** 车辆按原清单字段询问/登记实物清单（发车前）。 */
  async vehicleAsksList(orderId, { at = null } = {}) {
    const trip = this.tripForOrder(orderId);
    if (!trip) throw new BusinessError('NO_TRIP', `订单 ${orderId} 没有关联车次/清单`);
    const order = this.state.orders[orderId];
    const book = ensureTripBook(this.state, { trip, order: orderId });
    const activeTicket = this.state.tickets.filter((t) => t.order === orderId && t.status === 'active').at(-1);
    const box = activeTicket?.box ?? order?.box;
    let row = box ? findActiveRow(book, box) : null;
    if (box && !row) row = addListRow(this.state, { trip, order: orderId, boxSerial: box, role: 'primary', note: '车辆发车前实物清单登记' });
    this.store.journal('vehicle-asks-list', `车辆询问 ${trip} 清单（订单 ${orderId}，当前盒 ${box}）@${at ?? '?'}`, { trip, rowId: row?.id ?? null });
    await this.save();
    return tripView(this.state, this.model, trip);
  }

  /** 安排唯一复核工位（提交 review 命令；工位确认以 clockVerified 回证为准）。 */
  async scheduleReview({ box, orderId = 'endurance', at = null, start = null, end = null, commandId = 'bench-proof', port = 1 }) {
    const cfgSlot = this.model.case.review.slots[0];
    const s = start ?? cfgSlot[0];
    const e = end ?? cfgSlot[1];
    const existing = this.state.reviews.find((r) => r.commandId === commandId);
    if (existing) return { review: existing, duplicated: true };

    const overlap = this.state.reviews.find(
      (r) => r.port === port && ['booked', 'confirmed'].includes(r.status)
        && r.slot[0] < e && s < r.slot[1],
    );
    if (overlap) {
      throw new BusinessError('REVIEW_PORT_BUSY', `复核工位 #${port} 在 [${s},${e}) 已被 ${overlap.box}（${overlap.id}）占用`, {
        port, occupiedSlot: overlap.slot,
      });
    }
    const review = {
      id: newId('rev'),
      box,
      order: orderId,
      device: 'thermal',
      port,
      slot: [s, e],
      scheduledAt: at ?? s,
      commandId: String(commandId),
      status: 'booked',
      commandPhase: null,
      proof: null,
      history: [{ at: new Date().toISOString(), action: 'scheduled', minute: at ?? s }],
      createdAt: new Date().toISOString(),
    };
    this.state.reviews.push(review);
    this.state.boxes[box].status = 'review';
    this.store.journal('review-scheduled', `安排复核 ${box} 占用工位 #${port} [${s},${e})，请求号 ${commandId}`, { reviewId: review.id });

    const client = this.clients.thermal;
    if (client) {
      const result = await client.submitCommand({ id: commandId, verb: 'review', subject: box });
      review.commandPhase = result.record.phase;
      review.history.push({ at: new Date().toISOString(), action: 'command-accepted', phase: result.record.phase, outcome: result.outcome });
      if (result.record.phase === 'observed') await this.sync(['thermal']);
    } else {
      review.commandSubmit = 'pending-submit';
      this.store.journal('review-command-pending', '未连接温区设备，复核命令将在 recover 时补提交', { reviewId: review.id });
    }
    await this.save();
    return { review, duplicated: false };
  }

  /**
   * 交接统一入口：kind = stage | loan | load | return | dispatch。
   * 设备类动作向借还窗口提交同名命令，状态在真实回证同步后生效；
   * slip=true 表示值班员登记的现场凭单（如 A 在 45 分钟的退回单），立即入账。
   */
  async handover(spec) {
    const {
      kind, box, orderId = null, trip = null, at = null, proof = null,
      slip = false, commandId = null, note = null,
    } = spec;
    if (!this.state.boxes[box]) throw new BusinessError('UNKNOWN_BOX', `未知盒 ${box}`);
    const state = this.state;

    if (kind === 'loan') {
      const order = state.orders[orderId] ?? this.model.case.orders[orderId];
      if (!order) throw new BusinessError('UNKNOWN_ORDER', `借出必须指定订单`);
      const verdict = evaluateEligibility(state, this.model, box, order.grade);
      if (verdict.verdict !== 'eligible') {
        throw new BusinessError('QUALIFICATION_NOT_ESTABLISHED',
          `盒 ${box} 对订单 ${orderId}（${order.grade}）资格未核定（${verdict.verdict}）：${verdict.reasons.join('；')}。只有普通资格的盒无法开始耐久长试。`,
          { verdict });
      }
      this.assertBoxAvailable(box, orderId, { allowReview: true });
    }

    if (kind === 'load') {
      if (!trip) throw new BusinessError('MISSING_TRIP', '装车交接必须指定车次 trip');
      const book = ensureTripBook(state, { trip, order: orderId });
      const activeSigned = book.rows.find((r) => r.loadedProof && !r.returnProof && r.status !== 'superseded');
      if (activeSigned && activeSigned.boxSerial !== box) {
        throw new BusinessError('LIST_ALREADY_SIGNED', `清单 ${trip} 已签收 ${activeSigned.boxSerial}（${activeSigned.loadedProof}）；换盒须真实退回并重办`, { trip });
      }
      if (!findActiveRow(book, box)) addListRow(state, { trip, order: orderId ?? book.order, boxSerial: box });
    }
    if (kind === 'stage' && trip) {
      const book = ensureTripBook(state, { trip, order: orderId });
      if (!findActiveRow(book, box)) addListRow(state, { trip, order: orderId ?? book.order, boxSerial: box });
    }
    if (kind === 'return') {
      const runtime = state.boxes[box].status;
      if (!slip && !['staged', 'loaned', 'loaded', 'review'].includes(runtime)) {
        throw new BusinessError('NOT_OUT', `盒 ${box} 当前状态 ${runtime}，没有在外交接可归还`);
      }
    }

    const id = commandId ?? `cmd-${kind}-${box}${trip ? `-${trip}` : ''}${orderId ? `-${orderId}` : ''}${at != null ? `@${at}` : ''}`;
    let handover = state.handovers.find((h) => h.commandId === id);
    if (!handover) {
      handover = {
        id: newId('ho'),
        kind, box, order: orderId, trip, at,
        commandId: slip ? null : String(id),
        device: slip ? null : 'counter',
        status: 'commanded',
        receipt: null,
        slip: false,
        note,
        history: [{ at: new Date().toISOString(), action: 'created' }],
        createdAt: new Date().toISOString(),
      };
      state.handovers.push(handover);
    }

    if (slip) {
      const { applyHandoverEffect } = await import('./effects.mjs');
      const effects = applyHandoverEffect(state, handover, {
        slip: true, proof: proof ?? `SLIP-${handover.id}`, minute: at,
      });
      handover.note = note ?? '值班登记现场凭单';
      this.store.journal(`handover-${kind}-slip`, `${kind} 凭单交接 ${box}：${effects.join('；')}`, { handoverId: handover.id, proof });
      await this.save();
      return { handover, effects };
    }

    const client = this.clients.counter;
    if (!client) {
      handover.commandSubmit = 'pending-submit';
      this.store.journal('handover-command-pending', `${kind} ${box} 命令 ${id} 待设备连接后提交`, { handoverId: handover.id });
      await this.save();
      return { handover, pending: true };
    }
    const result = await client.submitCommand({ id: handover.commandId, verb: kind, subject: box });
    handover.commandPhase = result.record.phase;
    handover.history.push({ at: new Date().toISOString(), action: 'command-submitted', phase: result.record.phase, outcome: result.outcome });
    this.store.journal('handover-command', `提交 ${kind} 命令 ${handover.commandId}（${box}）→ ${result.outcome}/${result.record.phase}`, {
      handoverId: handover.id, outcome: result.outcome, phase: result.record.phase,
    });
    if (result.record.phase === 'observed') await this.sync(['counter']);
    await this.save();
    return { handover, commandOutcome: result.outcome, record: result.record };
  }

  /** 迟到冲突处置：登记新处置（典型为真实退回凭单 + 重新核定）。 */
  async disposeDiscrepancy(discrepancyId, { action = 'return-slip', box = null, orderId = null, at = null, proof = null, note = null } = {}) {
    const discrepancy = this.state.discrepancies.find((d) => d.id === discrepancyId);
    if (!discrepancy) throw new BusinessError('DISCREPANCY_NOT_FOUND', `没有冲突单 ${discrepancyId}`);
    if (discrepancy.status !== 'open') {
      throw new BusinessError('DISCREPANCY_CLOSED', `冲突单 ${discrepancyId} 已处置为 ${discrepancy.status}`);
    }
    const targetBox = box ?? discrepancy.primaryBox;
    const targetOrder = orderId ?? discrepancy.primaryOrder;
    const disposition = { action, at: at ?? null, proof: proof ?? null, note: note ?? null, decidedAt: new Date().toISOString() };

    if (action === 'return-slip') {
      const result = await this.handover({
        kind: 'return', box: targetBox, orderId: targetOrder, at,
        proof: proof ?? `RETURN-${targetBox}-${at ?? 'slip'}`, slip: true,
        note: `冲突 ${discrepancy.id} 处置：迟到证据 ${discrepancy.evidenceKey} 关联在外盒 ${targetBox}，办真实退回并待重新核定`,
      });
      disposition.handoverId = result.handover.id;
      disposition.proof = result.handover.receipt.proof;
      this.state.boxes[targetBox].conflictHold = false;
    } else if (action === 'dismiss') {
      disposition.detail = note ?? '值班员核对后认定证据不影响当前资格';
    } else if (action === 're-review') {
      const review = await this.scheduleReview({
        box: targetBox, orderId: targetOrder ?? 'endurance', at: at ?? null,
        commandId: `bench-proof-rereview-${discrepancy.id.toLowerCase()}`,
      });
      disposition.reviewId = review.review.id;
    } else {
      throw new BusinessError('UNKNOWN_DISPOSITION', `未知处置动作 ${action}`);
    }

    discrepancy.status = 'disposed';
    discrepancy.disposition = disposition;
    discrepancy.history.push({ at: new Date().toISOString(), action, detail: note ?? action, ...disposition });
    this.store.journal('discrepancy-disposed', `冲突 ${discrepancy.id} 处置：${action}（${targetBox}）`, {
      discrepancyId: discrepancy.id, disposition,
    });
    await this.save();
    return discrepancy;
  }

  /** 重新分析某份已入台账的迟到证据（例如接班人核对）。 */
  analyzeEvidence(evidenceId) {
    const evidence = this.state.evidence.find((e) => e.id === evidenceId)
      ?? this.state.evidence.find((e) => e.key === evidenceId);
    if (!evidence) throw new BusinessError('EVIDENCE_NOT_FOUND', `没有证据 ${evidenceId}`);
    return analyzeLateEvidence(this.state, this.model, evidence);
  }

  traceLoan(orderId, box) {
    return buildBasisTrace(this.state, this.model, orderId, box);
  }

  trip(trip) {
    return tripView(this.state, this.model, trip);
  }

  plan(options = {}) {
    return buildPlan(this.state, this.model, options);
  }

  eligibility(box, grade) {
    return evaluateEligibility(this.state, this.model, box, grade);
  }

  status() {
    const s = this.state;
    return {
      stateDir: this.store.stateDir,
      schema: s.schema,
      devices: s.devices,
      orders: Object.values(s.orders),
      boxes: Object.values(s.boxes),
      ticketCount: s.tickets.length,
      activeTickets: s.tickets.filter((t) => t.status === 'active'),
      reviews: s.reviews,
      handovers: s.handovers,
      lists: Object.values(s.lists).map((book) => ({
        trip: book.trip, order: book.order, signed: book.signed, rowCount: book.rows.length,
        rows: book.rows.map((r) => ({ boxSerial: r.boxSerial, loadedProof: r.loadedProof, status: r.status })),
      })),
      discrepancies: s.discrepancies,
      evidenceCount: s.evidence.length,
      journalCount: s.journal.length,
      syncMeta: s.syncMeta,
    };
  }
}
