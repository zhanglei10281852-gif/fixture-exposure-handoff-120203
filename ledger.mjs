#!/usr/bin/env node
// 台账 CLI：预约 / 换盒 / 安排复核 / 交接 / 归还 / 同步现场 / 接班恢复 / 排程与清单核对。
// 用法见 LEDGER.md。所有写操作持久化到 --state 目录（默认 ./.ledger）。
import { LedgerApp } from './src/engine.mjs';
import { parseArgs, BusinessError } from './src/util.mjs';
import { formatTrace } from './src/conflict.mjs';
import { formatTimeline } from './src/planning.mjs';
import { consumerRows } from './src/dispatch.mjs';

const { positional, options } = parseArgs(process.argv.slice(2));
const command = positional[0] ?? 'help';
const stateDir = options.state ?? process.env.LEDGER_STATE ?? `${process.cwd()}/.ledger`;
const asJson = Boolean(options.json);
const num = (value, fallback = null) => (value === undefined || value === true ? fallback : Number(value));

function out(data, human) {
  if (asJson) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  } else {
    process.stdout.write((human ?? JSON.stringify(data, null, 2)) + '\n');
  }
}

function fail(error) {
  if (error instanceof BusinessError) {
    process.stderr.write(`[${error.code}] ${error.message}\n`);
    if (asJson) process.stderr.write(JSON.stringify({ code: error.code, details: error.details ?? {} }, null, 2) + '\n');
    process.exitCode = 1;
  } else {
    process.stderr.write(`错误：${error?.stack ?? error}\n`);
    process.exitCode = 1;
  }
}

function help() {
  return `台账借还工具（Node.js）

用法：node ledger.mjs <命令> [选项] [--json] [--state 目录]

初始化与设备：
  init [--thermal-url URL] [--counter-url URL]          建立台账并载入 inputs/ 资料
  connect <thermal|counter> <url>                       登记两台现场模拟器地址
  sync [--device thermal|counter]                        拉取事件、落实回证（可重复）
  recover                                               接班人恢复：重建游标/补命令/续复核
  status                                                台账与设备总览

业务办理：
  reserve --order <display|endurance|side> --box <A|B|C> [--at 分钟] [--id 票号]
  swap --order display --from A --to B [--at 分钟] [--reason 文本]
  asks-list --order display                             车辆按原字段询问实物清单
  review schedule --box A [--order endurance] [--at 18] [--start 18] [--end 24] [--command-id bench-proof]
  stage  --box B --trip show-1 [--at 15] [--command-id ...]
  loan   --box A --order endurance [--at 26] [--command-id ...]
  load   --box B --trip show-1 [--order display] [--at 27] [--command-id ...]
  return --box B [--trip show-1] [--order display] [--at 36] [--proof 回证号] [--slip]
  handover <stage|loan|load|return|dispatch> ...        上述交接的统一入口
  dispose <冲突单id> --action return-slip|dismiss|re-review [--box A] [--order endurance] [--at 45] [--proof ...]

核对与分析：
  eligibility --box A --grade durable|ordinary          时钟/温区联合暴露与资格结论
  plan                                                  占用时间线 + 承诺 + 迟到情景
  list [--trip show-1]                                  车辆交接簿（原字段 + 可用步骤）
  consumer [--trip show-1]                              只输出 consumer.json 四字段行
  discrepancies                                         迟到证据冲突单
  trace --order endurance --box A                       当时出借依据链
  evidence [--box A]                                    已收现场证据
  help                                                  本帮助

环境变量：THERMAL_URL、COUNTER_URL 可在 init 时作为设备地址。
演练全流程：npm run drill（自动启动两台模拟器并走完剧本）。`;
}

async function openApp({ create = false } = {}) {
  if (create) {
    return LedgerApp.create({
      stateDir,
      thermalUrl: options['thermal-url'] ?? process.env.THERMAL_URL ?? null,
      counterUrl: options['counter-url'] ?? process.env.COUNTER_URL ?? null,
    });
  }
  return LedgerApp.open(stateDir);
}

async function main() {
  if (command === 'help' || options.help) {
    process.stdout.write(help() + '\n');
    return;
  }

  if (command === 'init') {
    const app = await openApp({ create: true });
    out({ ok: true, stateDir, status: app.status() }, `台账已初始化：${stateDir}\n设备：thermal=${app.state.devices.thermal.url ?? '未连接'} counter=${app.state.devices.counter.url ?? '未连接'}\n下一步：node ledger.mjs connect thermal <温区设备URL>`);
    return;
  }

  const app = await openApp();

  switch (command) {
    case 'connect': {
      const key = positional[1];
      const url = positional[2] ?? options.url;
      const info = await app.connect(key, url);
      out({ ok: true, key, info }, `已连接 ${key}：${info.source}（${info.role}）wire=${info.wire} boot=${info.boot}`);
      return;
    }
    case 'sync': {
      const keys = options.device ? [options.device] : ['thermal', 'counter'];
      const result = await app.sync(keys);
      out(result, Object.entries(result).map(([k, r]) =>
        `[${k}] 新事件 ${r.ingested ?? 0}，回证 ${r.receipts?.length ?? 0}，冲突 ${r.discrepancies?.length ?? 0}${r.error ? `，错误：${r.error}` : r.skipped ? `（${r.skipped}）` : ''}`).join('\n'));
      return;
    }
    case 'recover': {
      const result = await app.recover();
      out(result, [
        '接班人恢复完成：',
        ...Object.entries(result.sync).map(([k, r]) => `  ${k}: 新事件 ${r.ingested ?? 0}，回证 ${(r.receipts ?? []).map((x) => x.type).join(',') || '无'}`),
        `  补提交命令 ${result.resubmitted.length} 条`,
        `  未结束复核：${result.unfinishedReviews.map((r) => `${r.id}/${r.box}/${r.status}`).join('；') || '无'}`,
        `  待回证交接：${result.pendingHandovers.map((h) => `${h.id}/${h.kind}/${h.box}`).join('；') || '无'}`,
        `  未闭冲突：${result.openDiscrepancies.map((d) => d.id).join('；') || '无'}`,
      ].join('\n'));
      return;
    }
    case 'status': {
      const status = app.status();
      out(status, renderStatus(status));
      return;
    }
    case 'reserve': {
      const result = await app.reserve({
        orderId: options.order, box: options.box, at: num(options.at), id: options.id ?? null, note: options.reason ?? null,
      });
      out(result, `已预约 ${result.ticket.order} → ${result.ticket.box}，票号 ${result.ticket.id}；资格 ${result.qualification.verdict}`);
      return;
    }
    case 'swap': {
      const result = await app.swap({
        orderId: options.order, fromBox: options.from, toBox: options.to,
        at: num(options.at), reason: options.reason ?? null, id: options.id ?? null,
      });
      out(result, `换盒完成：${result.oldTicket.id}（${result.oldTicket.box}）已失效；新票 ${result.newTicket.id} → ${result.newTicket.box}（${result.qualification.verdict}）`);
      return;
    }
    case 'asks-list': {
      const view = await app.vehicleAsksList(options.order, { at: num(options.at) });
      out(view, renderTrip(view));
      return;
    }
    case 'review': {
      if (positional[1] !== 'schedule') throw new BusinessError('BAD_USAGE', '用法：review schedule --box A [--command-id bench-proof]');
      const result = await app.scheduleReview({
        box: options.box, orderId: options.order ?? 'endurance', at: num(options.at),
        start: num(options.start), end: num(options.end), commandId: options['command-id'] ?? 'bench-proof',
        port: Number(options.port ?? 1),
      });
      out(result, `复核已安排：${result.review.id} 盒 ${result.review.box} 工位#${result.review.port} 时段 [${result.review.slot})；命令号 ${result.review.commandId}，设备阶段 ${result.review.commandPhase ?? '待连接'}`);
      return;
    }
    case 'stage':
    case 'loan':
    case 'load':
    case 'return':
    case 'dispatch':
    case 'handover': {
      const kind = command === 'handover' ? positional[1] : command;
      const result = await app.handover({
        kind,
        box: options.box,
        orderId: options.order ?? null,
        trip: options.trip ?? null,
        at: num(options.at),
        proof: options.proof ?? null,
        slip: Boolean(options.slip),
        commandId: options['command-id'] ?? null,
        note: options.note ?? null,
      });
      const h = result.handover;
      out(result, `交接 ${kind} ${h.box}：${h.status}${h.receipt ? `，回证 ${h.receipt.key ?? h.receipt.proof}` : `，命令阶段 ${h.commandPhase ?? 'pending'}`}`);
      return;
    }
    case 'dispose': {
      const id = positional[1] ?? options.id;
      const d = await app.disposeDiscrepancy(id, {
        action: options.action ?? 'return-slip',
        box: options.box ?? null, orderId: options.order ?? null,
        at: num(options.at), proof: options.proof ?? null, note: options.note ?? options.reason ?? null,
      });
      out(d, `冲突 ${d.id} 已处置：${d.disposition.action}（${d.primaryBox}），状态 ${d.status}`);
      return;
    }
    case 'eligibility': {
      const result = app.eligibility(options.box, options.grade ?? 'ordinary');
      out(result, renderEligibility(result));
      return;
    }
    case 'plan': {
      const plan = app.plan({ asOfMinute: num(options['as-of']) });
      out(plan, formatTimeline(plan) + '\n\n' + plan.headline.keyAnswer + '\n\n迟到情景：\n' + plan.contingency.scenarios
        .map((s) => `  - ${s.id}: ${s.trigger} → ${s.affected.map((a) => `${a.order}=${a.outcome}`).join(',')}；仍兑现 [${s.surviving.join(', ')}]`).join('\n'));
      return;
    }
    case 'list': {
      const trip = options.trip ?? app.model.consumer.prior.trip;
      const view = app.trip(trip);
      out(view, renderTrip(view));
      return;
    }
    case 'consumer': {
      const trip = options.trip ?? app.model.consumer.prior.trip;
      const rows = consumerRows(app.state, trip);
      out(rows, rows.map((r) => `${r.trip}\t${r.order}\t${r.boxSerial}\t${r.loadedProof ?? ''}`).join('\n'));
      return;
    }
    case 'discrepancies': {
      out(app.state.discrepancies, app.state.discrepancies.length
        ? app.state.discrepancies.map((d) => `${d.id} [${d.status}] ${d.evidenceKey}@${d.businessMinute} 主关联 ${d.primaryBox}/${d.primaryOrder ?? '-'}${d.disposition ? ` 处置=${d.disposition.action}` : ''}`).join('\n')
        : '暂无冲突单');
      return;
    }
    case 'trace': {
      const chain = app.traceLoan(options.order ?? 'endurance', options.box ?? 'A');
      out(chain, formatTrace(chain));
      return;
    }
    case 'evidence': {
      const items = options.box ? app.state.evidence.filter((e) => e.payload?.serial === options.box || e.key.includes(options.box.toLowerCase())) : app.state.evidence;
      out(items, items.map((e) => `[${e.device} boot${e.boot} seq${e.seq}] ${e.key} ${e.kind}@${e.minute} ${JSON.stringify(e.payload)}`).join('\n') || '暂无证据（先 sync 设备或运行 drill）');
      return;
    }
    default:
      throw new BusinessError('UNKNOWN_COMMAND', `未知命令 ${command}；运行 node ledger.mjs help`);
  }
}

function renderStatus(status) {
  const lines = [`台账目录：${status.stateDir}`, `证据 ${status.evidenceCount} 条 / 日志 ${status.journalCount} 条`];
  for (const [key, device] of Object.entries(status.devices)) {
    lines.push(`设备 ${key}: ${device.url ?? '未连接'} boot=${device.boot ?? '-'} tail=${device.tail} 代次=${device.generations.length}`);
  }
  lines.push('订单：' + status.orders.map((o) => `${o.id}:${o.status}->${o.box ?? '-'}`).join('；'));
  lines.push('盒子：' + status.boxes.map((b) => `${b.serial}(${b.tag})=${b.status}${b.currentOrder ? `/${b.currentOrder}` : ''}`).join('；'));
  lines.push('有效票：' + (status.activeTickets.map((t) => `${t.id}[${t.order}->${t.box}]`).join('；') || '无'));
  lines.push('复核：' + (status.reviews.map((r) => `${r.id}/${r.box}/${r.status}${r.proof ? `/${r.proof.proof}` : ''}`).join('；') || '无'));
  lines.push('交接：' + (status.handovers.map((h) => `${h.kind}:${h.box}/${h.status}${h.receipt?.proof ? `(${h.receipt.proof})` : ''}`).join('；') || '无'));
  lines.push('清单：' + status.lists.map((l) => `${l.trip}[signed=${l.signed},rows=${l.rowCount}]`).join('；'));
  lines.push('冲突：' + (status.discrepancies.map((d) => `${d.id}:${d.status}`).join('；') || '无'));
  return lines.join('\n');
}

function renderEligibility(r) {
  const lines = [
    `盒 ${r.box}（短标签 ${r.tag}）对 ${r.grade}：${r.verdict.toUpperCase()}（额度 ${r.limit}，最坏余量 ${r.worstCaseMargin ?? '-'}）`,
    ...r.drift.map((d) => `  boot ${d.boot} 偏移范围 ${JSON.stringify(d.offsetRange)}${d.verifiedBy ? ` 已由 ${d.verifiedBy.proof} 收窄@${d.verifiedBy.at}` : '（未复核收窄）'}`),
    `  冷藏暴露联合界 min=${r.exposure.cold.min} max=${r.exposure.cold.max}（各 boot：${r.exposure.cold.perBoot.map((b) => `${b.boot}:[${b.min},${b.max}]@δ=${b.atMin}/${b.atMax}`).join('，')}）`,
    `  热区暴露 [${r.exposure.hot.min}, ${r.exposure.hot.max}]；已确认温区总暴露 [${r.exposure.confirmedTotal.min}, ${r.exposure.confirmedTotal.max}]`,
    ...r.certificates.map((c) => `  证书 ${c.grade}:${c.proof}（${c.source}）`),
    ...r.exposure.unattributed.map((u) => `  警告：装入位置 ${u.at} 无温区资料，区间 ${JSON.stringify(u.local)} 不能计作冷藏发生`),
    ...r.reasons.map((reason) => `  依据：${reason}`),
  ];
  return lines.join('\n');
}

function renderTrip(view) {
  if (!view.exists) return `车次 ${view.trip} 尚无清单`;
  const lines = [`车次 ${view.trip}（订单 ${view.order}，签收=${view.signed}）当前最远步骤：${view.furthestStep} — ${view.furthestLabel}`];
  for (const row of view.rows) {
    lines.push(`  行 ${row.id} [${row.role}/${row.status}] ${row.order} ${row.boxSerial} loadedProof=${row.loadedProof ?? 'null'}${row.stagedProof ? ` staged=${row.stagedProof}` : ''}${row.returnProof ? ` return=${row.returnProof}` : ''} → ${row.usability.label}`);
    if (row.eligibility) lines.push(`      资格(${row.eligibility.grade}): ${row.eligibility.verdict}${row.openConflict ? `；开放冲突 ${row.openConflict.id}` : ''}；可用于当前步骤=${row.usableNow}`);
  }
  lines.push('  调度原字段：' + JSON.stringify(view.consumerRows));
  return lines.join('\n');
}

main().catch(fail);
