import { join } from 'node:path';
import { bundledInputs, readJson } from './util.mjs';

/**
 * 装载演练资料：case.json（工作日计划与既有现场事实）、
 * consumer.json（车辆交接簿沿用字段与旧样例）、两台设备的报告资料。
 * 设备报告资料只用于演练面板与语义对照；台账受理以设备实时事件为准。
 */
export async function loadCaseModel({
  inputDir = bundledInputs,
  caseFile = join(inputDir, 'case.json'),
  consumerFile = join(inputDir, 'consumer.json'),
  stationAFile = join(inputDir, 'station-a.json'),
  stationBFile = join(inputDir, 'station-b.json'),
} = {}) {
  const [casing, consumer, stationThermal, stationCounter] = await Promise.all([
    readJson(caseFile),
    readJson(consumerFile),
    readJson(stationAFile),
    readJson(stationBFile),
  ]);
  validateCase(casing);
  return {
    inputDir,
    casePath: caseFile,
    consumerPath: consumerFile,
    case: casing,
    consumer,
    stations: { thermal: stationThermal, counter: stationCounter },
    zonesFor(location) {
      return casing.zones[location] ?? [];
    },
    box(serial) {
      return casing.boxes[serial];
    },
    order(id) {
      return casing.orders[id];
    },
  };
}

function validateCase(casing) {
  if (!casing || typeof casing !== 'object') throw new Error('case.json 应为对象');
  for (const key of ['boxes', 'zones', 'clockRange', 'reads', 'review', 'orders', 'events', 'controls']) {
    if (!(key in casing)) throw new Error(`case.json 缺少字段 ${key}`);
  }
  for (const [serial, box] of Object.entries(casing.boxes)) {
    if (!box.limits || typeof box.limits.durable !== 'number' || typeof box.limits.ordinary !== 'number') {
      throw new Error(`case.json 盒子 ${serial} 缺少 grade limits`);
    }
  }
}

/** 把 case.events 的数组行转成带字段名的计划事件。 */
export function planEvents(model) {
  return model.case.events.map((row, index) => ({
    index,
    minute: row[0],
    kind: row[1],
    args: row.slice(2),
    raw: row,
  }));
}

/** 关键控制量（演练脚本与迟到场景共用）。 */
export function controls(model) {
  return model.case.controls;
}
