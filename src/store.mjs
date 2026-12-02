import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonAtomic, newId, BusinessError } from './util.mjs';

export const LEDGER_SCHEMA = 1;
export const LEDGER_FILE = 'ledger.json';

/**
 * 台账持久化：单个 JSON 状态文件 + 只追加的 journal。
 * 值班员 CLI 的每次调用都是一个新进程，接班人用同一 stateDir 打开即可继续，
 * 未结束的复核/交接、设备游标与命令请求号都在文件里。
 */
export class LedgerStore {
  constructor(state, stateDir) {
    this.state = state;
    this.stateDir = stateDir;
    this.file = join(stateDir, LEDGER_FILE);
    this._saveChain = Promise.resolve();
  }

  static async open(stateDir, model) {
    await mkdir(stateDir, { recursive: true });
    const file = join(stateDir, LEDGER_FILE);
    if (existsSync(file)) {
      const { readFile } = await import('node:fs/promises');
      const state = JSON.parse(await readFile(file, 'utf8'));
      if (state.schema !== LEDGER_SCHEMA) throw new Error(`台账 schema 版本不兼容：${state.schema}`);
      return new LedgerStore(state, stateDir);
    }
    if (!model) {
      throw new BusinessError('LEDGER_NOT_FOUND', `台账不存在：${file}；请先运行 node ledger.mjs init --state ${stateDir}`);
    }
    const state = initialState(model);
    const store = new LedgerStore(state, stateDir);
    await store.persist();
    return store;
  }

  /** 测试/演练可直接构造。 */
  static fromState(state, stateDir = '/tmp/ledger-state') {
    return new LedgerStore(state, stateDir);
  }

  async persist() {
    this.state.updatedAt = new Date().toISOString();
    const snapshot = structuredClone(this.state);
    this._saveChain = this._saveChain.then(() => writeJsonAtomic(this.file, snapshot));
    await this._saveChain;
  }

  journal(type, summary, data = {}) {
    const entry = {
      seq: this.state.journal.length + 1,
      at: new Date().toISOString(),
      type,
      summary,
      ...data,
    };
    this.state.journal.push(entry);
    return entry;
  }

  findById(collection, id) {
    return this.state[collection].find((item) => item.id === id) ?? null;
  }

  uniqueId(prefix) {
    return newId(prefix);
  }
}

function initialState(model) {
  const casing = model.case;
  const now = new Date().toISOString();
  return {
    schema: LEDGER_SCHEMA,
    createdAt: now,
    updatedAt: now,
    inputs: {
      casePath: model.casePath,
      consumerPath: model.consumerPath,
      inputDir: model.inputDir,
    },
    devices: {
      thermal: {
        key: 'thermal',
        source: model.stations.thermal.source,
        role: model.stations.thermal.role,
        wire: model.stations.thermal.wire,
        url: null,
        boot: null,
        tail: 0,
        cursor: 0,
        generations: [],
      },
      counter: {
        key: 'counter',
        source: model.stations.counter.source,
        role: model.stations.counter.role,
        wire: model.stations.counter.wire,
        url: null,
        boot: null,
        tail: 0,
        cursor: 0,
        generations: [],
      },
    },
    // 工作日计划事件（case.events）作为既有计划事实留档。
    planEvents: casing.events.map((row, index) => ({ index, minute: row[0], kind: row[1], args: row.slice(2) })),
    drifts: structuredClone(casing.clockRange),
    driftProofs: {},
    orders: Object.fromEntries(
      Object.entries(casing.orders).map(([id, spec]) => [id, { id, ...spec, status: 'declared', box: null, ticketId: null }]),
    ),
    boxes: Object.fromEntries(
      Object.entries(casing.boxes).map(([serial, spec]) => [
        serial,
        {
          serial,
          tag: spec.tag,
          planLocation: spec.location,
          status: 'at-location', // at-location | reserved | review | staged | loaned | loaded | returned | handed-over
          currentOrder: null,
          currentTrip: null,
          runtimeNote: `计划装入位置 ${spec.location}`,
        },
      ]),
    ),
    certificates: Object.entries(casing.boxes)
      .filter(([, spec]) => spec.ordinaryCertificate)
      .map(([box, spec]) => ({
        id: `cert-seed-${box}`,
        box,
        grade: 'ordinary',
        proof: spec.ordinaryCertificate,
        label: spec.tag,
        source: 'case',
        minute: null,
      })),
    // case.reads 是恢复出的既有温区读头事实；设备事件到达后按内容关联。
    readings: casing.reads.map((read, index) => ({
      id: `seed-reading-${read.box}-${index}`,
      box: read.box,
      boot: read.boot,
      local: structuredClone(read.local),
      at: read.at,
      origin: 'case',
      linkedEvidenceId: null,
    })),
    tickets: [],
    reviews: [],
    handovers: [],
    evidence: [],
    evidenceIndex: {}, // eventUid -> evidence id（幂等）
    lists: {}, // trip -> TripBook
    discrepancies: [],
    journal: [],
    syncMeta: { lastSyncAt: {} },
  };
}

/** 消费者交接簿的初始样例行（consumer.json.prior，loadedProof 允许为 null）。 */
export function ensurePriorList(state, consumer) {
  const prior = consumer.prior;
  if (!prior || state.lists[prior.trip]) return state.lists[prior.trip] ?? null;
  state.lists[prior.trip] = {
    trip: prior.trip,
    order: prior.order,
    rows: [
      {
        id: `row-prior-${prior.trip}`,
        trip: prior.trip,
        order: prior.order,
        boxSerial: prior.boxSerial,
        loadedProof: prior.loadedProof ?? null,
        role: 'prior',
        status: 'prior-unsigned',
        stagedProof: null,
        returnProof: null,
        linkedRowId: null,
        note: 'consumer.json 沿用的上一轮样例行；合同允许 loadedProof 为 null',
        createdAt: new Date().toISOString(),
      },
    ],
    signed: false,
  };
  return state.lists[prior.trip];
}
