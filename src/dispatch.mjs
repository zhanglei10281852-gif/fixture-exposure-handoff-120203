import { evaluateEligibility } from './eligibility.mjs';

/**
 * 车辆调度交接簿：严格沿用 inputs/consumer.json 的 readback 字段
 * { trip, order, boxSerial, loadedProof }。
 *
 * 合同要点：
 *  - loadedProof 允许为 null（未签收的旧行/准备行）；
 *  - 一旦有现场签收（loadedProof 非空），换盒必须保留原行并关联退回证明，
 *    新清单仍按相同 trip 查询（追加新行，不改写旧行）。
 */

export function getTripBook(state, trip) {
  return state.lists[trip] ?? null;
}

export function ensureTripBook(state, { trip, order }) {
  if (!state.lists[trip]) {
    state.lists[trip] = { trip, order: order ?? null, rows: [], signed: false };
  }
  if (order && !state.lists[trip].order) state.lists[trip].order = order;
  return state.lists[trip];
}

let rowSeq = 0;
function rowId(prefix) {
  rowSeq += 1;
  return `row-${prefix}-${Date.now().toString(36)}-${rowSeq}`;
}

/** 追加一条清单行（准备/替换）。 */
export function addListRow(state, { trip, order, boxSerial, role = 'primary', note = null }) {
  const book = ensureTripBook(state, { trip, order });
  const row = {
    id: rowId(trip),
    trip,
    order: order ?? book.order,
    boxSerial,
    loadedProof: null,
    role, // prior | primary | replacement
    status: 'prepared',
    stagedProof: null,
    stagedMinute: null,
    returnProof: null,
    returnMinute: null,
    linkedRowId: null,
    note,
    createdAt: new Date().toISOString(),
  };
  book.rows.push(row);
  return row;
}

export function findActiveRow(book, boxSerial) {
  // 上一轮的 prior 样例行（可能 loadedProof=null）不属于本轮清单，不能被复用。
  return [...book.rows].reverse().find(
    (row) => row.boxSerial === boxSerial && row.role !== 'prior'
      && !row.returnProof && row.status !== 'superseded',
  ) ?? null;
}

/** 现场备装签收（staged 回证）落到清单行。 */
export function applyStaging(state, { trip, boxSerial, proof, minute }) {
  const book = getTripBook(state, trip);
  if (!book) return null;
  let row = findActiveRow(book, boxSerial);
  if (!row) row = addListRow(state, { trip, order: book.order, boxSerial });
  if (row.stagedProof && row.stagedProof !== proof) {
    throw new Error(`清单 ${trip} 的 ${boxSerial} 已有备装回证 ${row.stagedProof}`);
  }
  row.stagedProof = proof;
  row.stagedMinute = minute ?? null;
  if (row.status === 'prepared') row.status = 'staged';
  return row;
}

/** 车辆装车签收（loaded 回证）：这是清单“一经签收”的分水岭。 */
export function applyLoaded(state, { trip, order, boxSerial, proof, minute }) {
  const book = ensureTripBook(state, { trip, order });
  let row = findActiveRow(book, boxSerial);
  if (!row) row = addListRow(state, { trip, order: order ?? book.order, boxSerial });
  if (row.loadedProof && row.loadedProof !== proof) {
    throw new Error(`清单 ${trip} 的 ${boxSerial} 已签收为 ${row.loadedProof}`);
  }
  row.loadedProof = proof;
  row.loadedMinute = minute ?? null;
  row.status = 'signed';
  book.signed = true;
  return row;
}

/** 真实退回回证关联到原清单行，释放该实体；旧行保留不删。 */
export function applyReturn(state, { trip, boxSerial, proof, minute }) {
  const book = getTripBook(state, trip);
  if (!book) return null;
  const row = [...book.rows].reverse().find((r) => r.boxSerial === boxSerial && r.loadedProof)
    ?? findActiveRow(book, boxSerial);
  if (!row) return null;
  row.returnProof = proof;
  row.returnMinute = minute ?? null;
  row.status = 'released';
  return row;
}

/** 签收后换盒重做：旧行标记 superseded 并挂退回证明，追加同 trip 新行。 */
export function redoAfterSignedReturn(state, { trip, oldBox, newBox, returnProof, returnMinute, order }) {
  const book = getTripBook(state, trip);
  const oldRow = book ? [...book.rows].reverse().find((r) => r.boxSerial === oldBox && r.loadedProof) : null;
  if (!oldRow) {
    throw new Error(`签收后换盒需要先有 ${oldBox} 的装车签收行；未找到可关联的原行`);
  }
  if (!returnProof) {
    throw new Error('清单已签收，换盒必须先办真实退回并提供退回证明');
  }
  oldRow.returnProof = returnProof;
  oldRow.returnMinute = returnMinute ?? oldRow.returnMinute;
  oldRow.status = 'superseded';
  const newRow = addListRow(state, {
    trip, order: order ?? oldRow.order, boxSerial: newBox, role: 'replacement',
    note: `签收后换盒重做；原行 ${oldRow.id} 保留并关联退回证明 ${returnProof}`,
  });
  newRow.linkedRowId = oldRow.id;
  return { oldRow, newRow };
}

/** 按 consumer.json 的原字段输出（车辆调度每天按此接收装车信息）。 */
export function consumerRows(state, trip) {
  const book = getTripBook(state, trip);
  if (!book) return [];
  return book.rows.map((row) => ({
    trip: row.trip,
    order: row.order,
    boxSerial: row.boxSerial,
    loadedProof: row.loadedProof,
  }));
}

export function rowUsability(row) {
  if (row.status === 'superseded') return { step: 'superseded', label: '原行已被退回重做取代（保留留痕）', level: 0 };
  if (row.status === 'released' || row.returnProof) return { step: 'released', label: `已签收 ${row.loadedProof} 且已退回 ${row.returnProof}，实体释放`, level: 4 };
  if (row.status === 'signed' || row.loadedProof) return { step: 'signed', label: `车辆已签收实体（${row.loadedProof}），清单生效`, level: 3 };
  if (row.status === 'staged' || row.stagedProof) return { step: 'staged', label: `已收进待装区（${row.stagedProof}），尚未装车签收`, level: 2 };
  return { step: 'prepared', label: '清单已登记，尚无现场回证', level: 1 };
}

/** 车队核对“这份清单目前可用到哪一步”，并实时复核行内盒子的资格。 */
export function tripView(state, model, trip) {
  const book = getTripBook(state, trip);
  if (!book) return { trip, exists: false, rows: [] };
  const rows = book.rows.map((row) => {
    const grade = state.orders[row.order]?.grade ?? model.order(row.order)?.grade ?? 'ordinary';
    let eligibility = null;
    try {
      eligibility = evaluateEligibility(state, model, row.boxSerial, grade);
    } catch {
      eligibility = null;
    }
    const usability = rowUsability(row);
    const conflict = state.discrepancies.find(
      (d) => d.status === 'open' && d.links?.some((l) => l.box === row.boxSerial),
    );
    return {
      ...row,
      fields: { trip: row.trip, order: row.order, boxSerial: row.boxSerial, loadedProof: row.loadedProof },
      usability,
      eligibility: eligibility ? { verdict: eligibility.verdict, grade, reasons: eligibility.reasons } : null,
      openConflict: conflict ? { id: conflict.id, evidenceKey: conflict.evidenceKey, status: conflict.status } : null,
      usableNow: usability.level >= 2 && usability.level <= 3 && eligibility?.verdict !== 'ineligible' && !conflict,
    };
  });
  const furthest = rows.reduce((best, row) => (row.usability.level > (best?.usability.level ?? 0) ? row : best), null);
  return {
    trip,
    exists: true,
    order: book.order,
    signed: book.signed,
    furthestStep: furthest?.usability.step ?? 'empty',
    furthestLabel: furthest?.usability.label ?? '清单为空',
    rows,
    consumerRows: consumerRows(state, trip),
  };
}

export function allTrips(state) {
  return Object.keys(state.lists);
}
