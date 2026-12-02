import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { LedgerApp } from './engine.mjs';
import { loadCaseModel } from './case-model.mjs';
import { evaluateEligibility } from './eligibility.mjs';
import { formatTrace } from './conflict.mjs';

const simEntry = fileURLToPath(new URL('../field-sim.mjs', import.meta.url));
const stationFiles = {
  thermal: fileURLToPath(new URL('../inputs/station-a.json', import.meta.url)),
  counter: fileURLToPath(new URL('../inputs/station-b.json', import.meta.url)),
};

async function startSim(key, configFile, stateFile, children) {
  const child = spawn(process.execPath, [simEntry, configFile, stateFile], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const lines = createInterface({ input: child.stdout });
  const online = once(lines, 'line');
  const exited = once(child, 'exit').then(([code]) => {
    throw new Error(`模拟设备 ${key} 提前退出 code=${code}\n${stderr}`);
  });
  const [line] = await Promise.race([online, exited]);
  const info = JSON.parse(line);
  return { child, url: info.url, source: info.source };
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const down = once(child, 'exit');
  child.kill('SIGTERM');
  await down;
}

/**
 * 完整剧本演练：启动两台真实模拟器 → 台账办理全部业务 → 以面板身份投放
 * 各份现场回证 → sync 落实 → 打印并保存分析报告。
 *
 * 剧本严格对应 inputs/case.json 的分钟线与 controls：
 *  6 rack-a 温区读头；8 B 普通证书；9 展示订 A；13 耐久请求；
 *  15 换盒 A→B + 清单 + B 备装实收；16 侧边请求；20 温区网关换代（接班人恢复）；
 *  24 复核 clockVerified 收窄偏移；26 A 借给耐久；27 B 装车签收 vehicle-D30；
 *  29 迟到 openingObserved 冲突 → 追出借依据；36 B 真实退回；45 A 退回凭单处置。
 */
export async function runDrill(options = {}) {
  const keepState = Boolean(options.keepState);
  const stateDir = options.stateDir
    ?? await mkdtemp(join(tmpdir(), 'ledger-drill-'));
  await mkdir(join(stateDir, 'field-state'), { recursive: true });
  const children = [];
  const beats = [];
  const beat = async (name, fn) => {
    const started = Date.now();
    try {
      const detail = await fn();
      beats.push({ name, ok: true, ms: Date.now() - started, detail: detail ?? null });
      return detail;
    } catch (error) {
      beats.push({ name, ok: false, ms: Date.now() - started, error: error.message, code: error.code ?? null });
      throw error;
    }
  };

  const report = { startedAt: new Date().toISOString(), stateDir, beats, devices: {}, eligibility: {}, decisions: {} };
  let duty = null;
  try {
    const thermalState = join(stateDir, 'field-state', 'thermal.json');
    const counterState = join(stateDir, 'field-state', 'counter.json');
    const thermalSim = await startSim('thermal', stationFiles.thermal, thermalState, children);
    const counterSim = await startSim('counter', stationFiles.counter, counterState, children);
    report.devices.urls = { thermal: thermalSim.url, counter: counterSim.url };

    duty = await LedgerApp.create({
      stateDir,
      thermalUrl: thermalSim.url,
      counterUrl: counterSim.url,
    });
    const thermal = duty.device('thermal');
    const counter = duty.device('counter');
    const model = duty.model;

    // —— 既有现场证据的实时来源 ——
    await beat('m6 温区读头 rack-a（A 的 rack 热/冷段与本地 [6,9]）', async () => {
      const res = await thermal.panelReport({ key: 'rack-a' });
      if (res.status !== 201) throw new Error('rack-a 投放失败 ' + res.status);
      const sync = await duty.sync(['thermal']);
      return { panelStatus: res.status, ingested: sync.thermal.ingested, linked: duty.state.readings.find((r) => r.box === 'A')?.linkedEvidenceId != null };
    });

    await beat('m8 借还窗口 B 普通用途证书 B-normal', async () => {
      const res = await counter.panelReport({ key: 'box-b' });
      if (res.status !== 201) throw new Error('box-b 投放失败 ' + res.status);
      const sync = await duty.sync(['counter']);
      return { panelStatus: res.status, certs: duty.state.certificates.map((c) => `${c.box}:${c.proof}`) };
    });

    // —— 早班给展示先订 A ——
    await beat('m9 预约 display → A（票 T-display-A-morning）', async () => {
      const r = await duty.reserve({ orderId: 'display', box: 'A', at: 9, id: 'T-display-A-morning' });
      report.eligibility.displayAat9 = r.qualification.verdict;
      return { ticket: r.ticket.id, qualification: r.qualification.verdict };
    });

    await beat('m13 耐久组请求 durable（截止 28）', async () => {
      duty.state.orders.endurance.status = 'requested';
      duty.store.journal('order-request', '耐久组到场请求 durable 长试盒，装机截止 28', { at: 13 });
      await duty.save();
      const table = {
        A: duty.eligibility('A', 'durable'),
        B: duty.eligibility('B', 'durable'),
        C: duty.eligibility('C', 'durable'),
      };
      report.eligibility.beforeReview = {
        A: { verdict: table.A.verdict, cold: table.A.exposure.cold, limit: table.A.limit, reasons: table.A.reasons },
        B: { verdict: table.B.verdict, cold: table.B.exposure.cold, limit: table.B.limit, reasons: table.B.reasons },
        C: { verdict: table.C.verdict, cold: table.C.exposure.cold, limit: table.C.limit },
      };
      return Object.fromEntries(Object.entries(table).map(([k, v]) => [k, v.verdict]));
    });

    // —— 展陈授权交接前替换 A→B；两张票原子切换；清单同 trip 追加 B 行 ——
    await beat('m15 换盒 display A→B + 车辆清单 + B 提前备装实收 staging-B', async () => {
      const swap = await duty.swap({
        orderId: 'display', fromBox: 'A', toBox: 'B', at: 15,
        reason: '展陈台授权交接前替换；A 转唯一复核工位消除时钟歧义',
        id: 'T-display-B-replace',
      });
      const ask = await duty.vehicleAsksList('display', { at: 15 });
      const stage = await duty.handover({
        kind: 'stage', box: 'B', trip: 'show-1', orderId: 'display', at: 15,
        commandId: 'stage-B-show-1',
      });
      const panel = await counter.panelReport({ key: 'read-12', command: 'stage-B-show-1' });
      if (panel.status !== 201) throw new Error('staging 回证投放失败 ' + panel.status + JSON.stringify(panel.body));
      const sync = await duty.sync(['counter']);
      return {
        oldTicket: swap.oldTicket.id + ':' + swap.oldTicket.status,
        newTicket: swap.newTicket.id + ':' + swap.newTicket.status,
        stageCommand: stage.handover.commandPhase,
        panelStatus: panel.status,
        receipt: sync.counter.receipts,
        listFurthest: duty.trip('show-1').furthestStep,
      };
    });

    // —— 侧边 C 凭既有证据独立承办 ——
    await beat('m16 请求 side → C；m20 独立路线交接 C-normal', async () => {
      await duty.reserve({ orderId: 'side', box: 'C', at: 16, id: 'T-side-C' });
      const dispatch = await duty.handover({
        kind: 'dispatch', box: 'C', orderId: 'side', at: 20,
        proof: 'C-independent-route-20', slip: true,
        note: 'C 有 C-normal 普通证书与 independent 路线，不受 A/B 冲突影响',
      });
      return { ticket: 'T-side-C', dispatchStatus: dispatch.handover.status };
    });

    // —— 安排唯一复核工位；请求号 bench-proof；幂等与同号异动作冲突 ——
    await beat('m18 安排 A 复核 [18,24)，命令号 bench-proof；验证幂等/409', async () => {
      const scheduled = await duty.scheduleReview({
        box: 'A', orderId: 'endurance', at: 18, commandId: 'bench-proof',
      });
      const duplicate = await thermal.submitCommand({ id: 'bench-proof', verb: 'review', subject: 'A' });
      let conflictStatus = null;
      try {
        await thermal.submitCommand({ id: 'bench-proof', verb: 'review', subject: 'B' });
      } catch (error) {
        conflictStatus = error.code ?? error.status ?? '409';
      }
      report.decisions.reviewCommand = {
        id: scheduled.review.id, commandId: 'bench-proof', phase: scheduled.review.commandPhase,
        duplicateOutcome: duplicate.outcome, duplicatePhase: duplicate.record.phase,
        sameIdDifferentSubject: conflictStatus,
      };
      return report.decisions.reviewCommand;
    });

    // —— 跨网关换代：面板重启温区设备；接班人用同一 stateDir 打开继续 ——
    await beat('m20 温区网关重启 boot 1→2，旧游标失效；接班人 recover', async () => {
      const rebooted = await thermal.panelReboot();
      await duty.noteGatewayRestart('thermal', { boot: rebooted.boot, minute: 20 });
      const successor = await LedgerApp.open(stateDir);
      const recovery = await successor.recover();
      duty = successor; // 此后所有办理由接班人实例完成
      report.decisions.successorRecovery = {
        rebootBoot: rebooted.boot,
        thermalGenerations: duty.state.devices.thermal.generations.map((g) => g.boot),
        unfinishedReviews: recovery.unfinishedReviews.map((r) => ({ id: r.id, box: r.box, status: r.status })),
        thermalIngestedAfterReboot: recovery.sync.thermal.ingested,
      };
      return report.decisions.successorRecovery;
    });

    // —— m24 复核回证（新 boot seq1）：偏移 [0,0]，A 耐久资格成立 ——
    await beat('m24 投放 clockVerified read-12（offset [0,0]，calibration-24）并同步', async () => {
      const panel = await duty.device('thermal').panelReport({ key: 'read-12', command: 'bench-proof' });
      if (panel.status !== 201) throw new Error('clockProof 投放失败 ' + panel.status + JSON.stringify(panel.body));
      const sync = await duty.sync(['thermal']);
      const review = duty.state.reviews.find((r) => r.commandId === 'bench-proof');
      const after = duty.eligibility('A', 'durable');
      report.eligibility.afterReview = {
        verdict: after.verdict,
        cold: after.exposure.cold,
        limit: after.limit,
        proof: review.proof,
        driftBefore: review.driftBefore,
        driftAfter: review.driftAfter,
        receipts: sync.thermal.receipts,
      };
      return { panelStatus: panel.status, reviewStatus: review.status, offset: review.proof.offset, verdict: after.verdict, coldMax: after.exposure.cold.max };
    });

    // —— m26 A 真正借给耐久组（资格闸口通过；loan 回证 loan-A26）——
    await beat('m26 A 借出给 endurance（loan-A26）', async () => {
      const loan = await duty.handover({
        kind: 'loan', box: 'A', orderId: 'endurance', at: 26, commandId: 'loan-A-endurance',
      });
      const panel = await duty.device('counter').panelReport({ key: 'loan-a', command: 'loan-A-endurance' });
      if (panel.status !== 201) throw new Error('loan 回证投放失败 ' + panel.status + JSON.stringify(panel.body));
      const sync = await duty.sync(['counter']);
      return { commandPhase: loan.handover.commandPhase, panelStatus: panel.status, receipts: sync.counter.receipts, boxStatus: duty.state.boxes.A.status };
    });

    // —— m27 B 装车签收 vehicle-D30，车辆清单生效 ——
    await beat('m27 B 装车签收 loaded-b / vehicle-D30（show-1）', async () => {
      const load = await duty.handover({
        kind: 'load', box: 'B', trip: 'show-1', orderId: 'display', at: 27, commandId: 'load-B-show-1',
      });
      const panel = await duty.device('counter').panelReport({ key: 'loaded-b', command: 'load-B-show-1' });
      if (panel.status !== 201) throw new Error('load 回证投放失败 ' + panel.status + JSON.stringify(panel.body));
      const sync = await duty.sync(['counter']);
      const view = duty.trip('show-1');
      report.listAfterLoad = view;
      return { commandPhase: load.handover.commandPhase, panelStatus: panel.status, receipts: sync.counter.receipts, furthest: view.furthestStep, consumerRows: view.consumerRows };
    });

    // —— m29 迟到的 openingObserved [3,6]：与在外支架冲突，追依据 ——
    await beat('m29 迟到 openingObserved open-late [3,6] → 冲突单与出借依据链', async () => {
      const panel = await duty.device('thermal').panelReport({ key: 'open-late' });
      if (panel.status !== 201) throw new Error('open-late 投放失败 ' + panel.status);
      const sync = await duty.sync(['thermal']);
      const d = duty.state.discrepancies.at(-1);
      const trace = duty.traceLoan('endurance', 'A');
      report.conflict = {
        discrepancyId: d?.id,
        status: d?.status,
        evidenceKey: d?.evidenceKey,
        primaryBox: d?.primaryBox,
        links: d?.links.map((l) => ({
          box: l.box, runtimeStatus: l.runtimeStatus, order: l.order, trip: l.trip,
          confidence: l.confidence, reasons: l.reasons,
          temporal: l.temporal.map((t) => ({ boot: t.boot, local: t.local, current: t.current, historical: t.historical })),
        })),
        basisTrace: trace,
        traceText: formatTrace(trace),
        syncDiscrepancies: sync.thermal.discrepancies,
      };
      return { discrepancyId: d?.id, primary: d?.primaryBox, linkBoxes: d?.links.map((l) => `${l.box}:${l.confidence}`), traceSteps: trace.length };
    });

    // —— m36 B 真实退回（return-B36），清单行关联退回证明、恢复柜内 ——
    await beat('m36 B 办理真实退回 returned-b / return-B36', async () => {
      const ret = await duty.handover({
        kind: 'return', box: 'B', trip: 'show-1', orderId: 'display', at: 36, commandId: 'return-B-36',
      });
      const panel = await duty.device('counter').panelReport({ key: 'returned-b', command: 'return-B-36' });
      if (panel.status !== 201) throw new Error('return 回证投放失败 ' + panel.status + JSON.stringify(panel.body));
      const sync = await duty.sync(['counter']);
      const view = duty.trip('show-1');
      report.listAfterReturn = view;
      return { commandPhase: ret.handover.commandPhase, panelStatus: panel.status, receipts: sync.counter.receipts, furthest: view.furthestStep, rows: view.rows.map((r) => ({ box: r.boxSerial, status: r.status, loadedProof: r.loadedProof, returnProof: r.returnProof })) };
    });

    // —— m45 按 controls.returnSlip 对 A/endurance 办退回凭单，闭环冲突 ——
    await beat('m45 冲突处置：A 耐久退回凭单 RETURN-A-45，冲突闭环', async () => {
      const d = await duty.disposeDiscrepancy('D-001', {
        action: 'return-slip', box: 'A', orderId: 'endurance', at: 45, proof: 'RETURN-A-45',
        note: '迟到证据与已在外 A 冲突；追到 m26 出借依据后办真实退回并待重新核定',
      });
      report.conflictAfterDispose = { id: d.id, status: d.status, disposition: d.disposition };
      return { discrepancy: d.id, status: d.status, returnHandover: d.disposition.handoverId, boxA: duty.state.boxes.A.status };
    });

    // —— 汇总分析 ——
    report.plan = duty.plan();
    report.finalTrip = duty.trip('show-1');
    report.finalStatus = duty.status();
    report.deviceCommands = {
      thermal: await thermal.listCommands(),
      counter: await counter.listCommands(),
    };
    report.finishedAt = new Date().toISOString();

    await writeFile(join(stateDir, 'drill-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
    return report;
  } finally {
    if (!keepState) {
      await Promise.all(children.map(stopChild));
      await rm(stateDir, { recursive: true, force: true }).catch(() => {});
    } else {
      await Promise.all(children.map(stopChild));
    }
  }
}

export function renderDrillReport(report) {
  const lines = [];
  lines.push('================ 台账全流程演练报告 ================');
  lines.push(`状态目录：${report.stateDir}`);
  lines.push('');
  lines.push('【节拍】');
  for (const b of report.beats) lines.push(`  ${b.ok ? '✓' : '✗'} ${b.name}${b.ok ? '' : `  -> ${b.error}`}`);
  lines.push('');
  lines.push('【资格核定】');
  const before = report.eligibility.beforeReview ?? {};
  for (const [box, info] of Object.entries(before)) {
    lines.push(`  复核前 ${box} durable: ${info.verdict} 冷藏界 ${JSON.stringify(info.cold)} 额度 ${info.limit}`);
  }
  const after = report.eligibility.afterReview;
  if (after) lines.push(`  复核后 A durable: ${after.verdict} 冷藏界 ${JSON.stringify(after.cold)} 额度 ${after.limit}（漂移 ${JSON.stringify(after.driftBefore)} → ${JSON.stringify(after.driftAfter)}，${after.proof.proof}）`);
  lines.push('');
  lines.push('【承诺与迟到情景】');
  for (const p of report.plan.promises) {
    lines.push(`  ${p.order.padEnd(10)} ${p.status.padEnd(20)} cutoff=${p.cutoff} securedAt=${p.securedAt ?? '-'} slack=${p.slack ?? '-'}`);
  }
  lines.push('  关键结论：' + report.plan.headline.keyAnswer);
  lines.push('');
  lines.push('【占用时间线】');
  for (const item of report.plan.occupancy) {
    const range = item.start === item.end ? `@${item.start}` : `[${item.start},${item.end})`;
    lines.push(`  ${range.padEnd(11)} ${item.resource} — ${item.activity} [${item.state}]`);
  }
  lines.push('');
  lines.push('【车辆清单 show-1】');
  lines.push('  ' + report.finalTrip.furthestLabel);
  for (const row of report.finalTrip.rows) {
    lines.push(`  - ${row.boxSerial} ${row.role}/${row.status} loaded=${row.loadedProof ?? 'null'} return=${row.returnProof ?? '-'}`);
  }
  lines.push('  调度原字段：' + JSON.stringify(report.finalTrip.consumerRows));
  lines.push('');
  if (report.conflict) {
    lines.push('【迟到冲突追溯】');
    lines.push(`  冲突单 ${report.conflict.discrepancyId} 主关联 ${report.conflict.primaryBox}；候选链接：${report.conflict.links.map((l) => `${l.box}(${l.confidence})`).join(', ')}`);
    lines.push(report.conflict.traceText.split('\n').map((l) => '  ' + l).join('\n'));
    lines.push(`  处置：${report.conflictAfterDispose?.status} ${JSON.stringify(report.conflictAfterDispose?.disposition)}`);
  }
  lines.push('');
  lines.push('【设备命令真实回证】');
  for (const [key, records] of Object.entries(report.deviceCommands)) {
    for (const r of records) lines.push(`  ${key}: ${r.id} ${r.verb}/${r.subject} phase=${r.phase} receipt=${r.receipt ?? '-'}`);
  }
  lines.push('====================================================');
  return lines.join('\n');
}
