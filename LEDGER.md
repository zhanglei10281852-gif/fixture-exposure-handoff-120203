# 支架盒借还台账（Node.js）

把 `inputs/case.json` 的工作日剧本做成一个可实际办理的借还台账：连接两台现场模拟器
（`inputs/station-a.json` 温区与复核仪 `thermal`、`inputs/station-b.json` 车边与借还柜
`counter`），支持**预约、换盒、安排复核、交接、归还、同步现场回证、接班恢复、冲突追溯
与发运承诺分析**。零第三方依赖，Node.js 22。

## 一键验证

```sh
npm test                 # 原有资料/模拟器测试 + 台账数学、流程、CLI、真实双机演练（20 项）
npm run drill            # 自动启动两台模拟器，走完 case.json 全剧本并打印报告
node inspect-inputs.mjs  # 资料检查（原有入口）
```

`npm run drill` 默认把台账与模拟器状态放在 `.ledger/drill/`（已被 .gitignore 忽略），
报告写到 `.ledger/drill/drill-report.json`。也可以：

```sh
node scripts/drill.mjs --state /tmp/my-drill --fresh
```

## 手工接两台模拟器办理

终端一、二分别启动设备（接口见 [field-link.md](field-link.md)）：

```sh
node field-sim.mjs inputs/station-a.json /tmp/station-a.json
node field-sim.mjs inputs/station-b.json /tmp/station-b.json
# 进程 stdout 会打印 {"url":"http://127.0.0.1:<port>",...}
```

终端三（把两个 URL 替换成实际回环地址）：

```sh
node ledger.mjs init --state ./.ledger --thermal-url http://127.0.0.1:a端口 --counter-url http://127.0.0.1:b端口
node ledger.mjs status --state ./.ledger
```

台账侧办理业务只会向设备 **提交命令**（`POST /commands`，请求号幂等）；物理事实由
演练面板/现场回证产生（`POST /panel/report`），台账用 `sync` 拉取事件并**只在真实回证
到达后迁移状态**：

```sh
# 早班给展示订 A；15 分钟授权换盒 B；B 提前备装
node ledger.mjs reserve --state ./.ledger --order display --box A --at 9 --json
node ledger.mjs swap    --state ./.ledger --order display --from A --to B --at 15 \
  --reason '展陈授权交接前替换' --json
node ledger.mjs review schedule --state ./.ledger --box A --command-id bench-proof --at 18
node ledger.mjs stage --state ./.ledger --box B --trip show-1 --order display --at 15 \
  --command-id stage-B-show-1

# 此时由演练面板投放回证（等价于 scripts/drill.mjs 里的面板动作）：
# 把 COUNTER_URL 换成借还窗口进程 stdout 打印的回环地址
COUNTER_URL=http://127.0.0.1:<counter端口>
curl -s -X POST "$COUNTER_URL/panel/report" -H 'Content-Type: application/json' \
  -d '{"key":"read-12","command":"stage-B-show-1"}'
node ledger.mjs sync --state ./.ledger --json
node ledger.mjs list --state ./.ledger --trip show-1
```

其余节拍对应命令：`review schedule`（thermal `review`）、`loan --box A --order endurance`、
`load --box B --trip show-1`、`return --box B --trip show-1`；温区重启后新进程执行
`node ledger.mjs recover --state ./.ledger` 即可按新 boot 重建游标、补核对命令并继续未结束
复核。没有设备回证报告的现场凭单（如剧本 45 分钟 A 的退回单）用
`return --box A --order endurance --at 45 --slip --proof RETURN-A-45` 登记，证据类型与
设备回证明确区分。

所有命令都支持 `--json`（机器可读）与 `--state <目录>`（默认 `./.ledger`，也可用
`LEDGER_STATE`）。完整命令清单：`node ledger.mjs help`。

## 领域规则（与剧本数据严格对应）

### 1. 身份按实体 serial，不按短标签

短标签 `K` 同时贴在实体盒 **A** 与 **B** 上；台账一切业务键使用 `A/B/C` serial，
标签只作展示。证据 `box-b` 自带 `serial:"B", label:"K"`，温区事件 `rack-a` 不带盒号，
由 `boxLocal=[6,9]`、`zone=rack`、`readingBoot=bootA` 与 `case.reads` 内容关联到 A。

### 2. 时钟漂移按 boot 共享，暴露上下界联合求

时段左闭右开、单位分钟。同一 `readingBoot`（如 `bootA`）内所有记录共享一个偏移 δ，
初始范围 `clockRange.bootA=[-2,1]`（读头恢复后多出的漂移段）。一条本地区间
`[l0,l1)` 的真实区间是 `[l0+δ,l1+δ)`，与温区段 `[z0,z1)` 的重合长度关于 δ 分段线性，
极值在漂移端点/跨段断点上精确枚举（`src/intervals.mjs`）。

**禁止把同一 boot 内不同记录各自算出的上下界拼成同一次累计暴露**；`jointExposureBounds`
按 boot 汇总同一 δ 下的函数再取极值，不同 boot（偏移独立）的界才允许相加。

剧本的核定结果（预算额度 `limits[grade]`，约束量为**已确认冷藏（cold）暴露的保守上界**）：

| 盒 | 等级 | 复核前冷藏界 | 结论 | 复核回证后 |
| --- | --- | --- | --- | --- |
| A（rack：热 [4,7)、冷 [7,15)；本地 [6,9)） | durable 额度 2 | `[0,3]` 跨过 2 | `ambiguous`，必须用唯一复核工位 | offset `[0,0]` → 冷藏恰为 **2**，`eligible`（边界合格） |
| B（cabinet 冷 [0,20)；本地 [2,5)，bootB `[0,0]`） | durable 额度 0 | 3 | `unrated`（只有普通证书 B-normal，领到也不能长试） | — |
| B | ordinary 额度 9 | `[3,3]` | `eligible` | — |
| C（side-cabinet 无温区资料；持 C-normal） | ordinary 额度 8 | 无位置证明不计冷藏 | `eligible`（证据未就绪已标注），走 independent 路线 | — |

复核回证 `clockVerified`（`read-12` / `calibration-24`，offset `[0,0]`）把 bootA 范围
取交集收窄；收窄前后的范围都留在复核记录里，供“当时出借依据”重建。

### 3. 票与清单的互斥/重做规则

- 每个订单同一时刻只有一张 `active` 票；`swap` 在同一原子变更里把旧票置 `superseded`、
  新票置 `active`，**两张票不可能同时有效**。
- `endurance` 不允许承诺后替换（`substitutionAllowed` 缺省为 false）；把 B 换给耐久会被
  拒，`loan` 时还会再做一次等级资格闸口——普通资格盒无法开始长试。
- 车辆交接簿严格沿用 `inputs/consumer.json` 的四字段
  `{trip, order, boxSerial, loadedProof}`，`loadedProof` 允许 null（上一轮样例
  `show-1/A/null` 保留为 `prior` 行）。
- 清单一旦出现 `loadedProof` 现场签收，换盒必须先有 `returned` 真实退回回证；否则
  `swap` 抛 `LIST_SIGNED_NEEDS_REAL_RETURN`。退回后重办：原行保留并挂
  `returnProof`、标记 `superseded`，追加同 `trip` 的 `replacement` 行并互链。
- `tripView` 给出清单当前最远可用步骤：`prepared → staged → signed → released/superseded`，
  并实时重算行内盒子资格与开放冲突；实物退回或晚到证据挂冲突时 `usableNow=false`，
  车队据此核对清单“目前可用到哪一步”。

### 4. 现场回证才生效；代次与接班人

- `review schedule` / `stage|loan|load|return` 只创建业务动作并 `POST /commands`
  （202 accepted；同请求号重试 200 原状态；同 id 异动作/对象 409）。
- 设备事件经 `sync` 分页摄入；温区设备重启后旧 `(boot,cursor)` 请求得到 409，
  同步层把 boot 切到新代次、游标重建为 0，并写 `gateway-generation` 日志。设备的
  `/commands` 记录跨重启保留（phase 变 `observed` 并附 receipt key）。
- 状态迁移只在匹配到回证事件（`payload.command` 或 receipt key）后发生；`recover`
  会同步两台设备、核对命令阶段、补提交台账有而设备没有的请求号，并列出未结束复核/
  待回证交接/未闭冲突。接班人用同一 `--state` 目录开新进程即可接着办理。
- 借还窗口的状态文件同样跨进程保留“上一轮备装签收”；`ledger-persistence.test.mjs`
  覆盖了杀进程→同状态文件重启→接班人/新台账连接核对的完整情形。

### 5. 迟到冲突与出借依据链

`openingObserved`（29 分钟送达，区间 `[3,6]`，无盒号）入台账后做关联分析：用各盒
读头在**当前收窄漂移**与**初始漂移范围**下分别计算与迟到区间的重合，并叠加已确认
温区段的空间相交、设备复核对象，给出全部候选链接（剧本中 A、B 同为 strong——这正是
同一短标签 K 两只盒的歧义）。系统创建 `D-001`，主关联到已借出的 A/endurance，并生成
不可变依据链：

```
1. [13] order-request        耐久请求（durable，截止 28）
2. [18] review-scheduled    唯一工位 #1 [18,24)，请求号 bench-proof
3. [20] gateway-generation-change  网关换代 boot→2，接班人续办
4. [24] review-receipt      read-12/calibration-24，漂移 [-2,1]→[0,0]
5. [24] eligibility-established  冷藏 [2,2] ≤ 额度 2 → eligible（复核前 ambiguous [0,3]）
6. [26] handover            loan-a / loan-A26 生效，A 在外
```

值班员用 `dispose D-001 --action return-slip --box A --order endurance --at 45
--proof RETURN-A-45` 办新处置（A 的真实退回凭单，对应 `case.controls.returnSlip`），
冲突闭环；C 的 side 独立路线全程不受影响。处置动作还支持 `dismiss`、`re-review`。

### 6. 排程与承诺分析（`node ledger.mjs plan`）

`buildPlan` 输出：

- **占用时间线**：复核工位 `[18,24)`（唯一端口，预约重叠会被拒）、待装区 B
  `[15,27)`（stage 实收→load 签收；未装车则以退回释放）、各交接点与独立路线；
- **三承诺状态**（均以现场回证为准）：
  - display（普通，截止 30，允许替换）：A 预约 9 → 换 B 15 → staging-B@15 →
    vehicle-D30 签收 @27，余量 3，`secured`；
  - endurance（durable，截止 28）：证明最晚 24（`24 + transportAfterProof 4 = 28`），
    证明 @24、A 借出 @26，`secured`；
  - side（普通，截止 21）：C 凭 C-normal 独立交接 @20，余量 1，`secured`；
- **迟到情景表**：若复核证明迟到至 `controls.lateProofAt=29`，则 `29+4=33>28`，
  endurance 不可兑现且无替代耐久盒（B 额度 0、C 无温区证据且独立），而 display
  （B 已 27 签收）与 side（C 20 交接）仍可兑现；另含证明缺失、展陈装车迟到、
  备装盒退回柜内重做、迟到 opening 冲突五种情景与处置建议。

## 代码结构

```
ledger.mjs                 CLI 入口（help 列出全部命令）
scripts/drill.mjs          演练入口（npm run drill）
src/
  intervals.mjs            半开区间、共享漂移联合暴露界（含禁止拼界的算法）
  case-model.mjs           载入 case/consumer/两台 station 资料
  eligibility.mjs           等级资格核定、候选表、漂移收窄
  store.mjs                JSON 台账持久化、journal、初始事实/上一轮清单
  field-client.mjs         模拟器 HTTP 客户端（object/lines、409 BootConflict、幂等命令）
  sync.mjs                  事件分页、boot 游标重建、回证语义落实、命令核对
  effects.mjs              回证→状态迁移（设备事件与凭单共用）
  dispatch.mjs             车辆交接簿四字段、清单行生命周期、签收/退回/重做
  conflict.mjs              迟到证据关联、D 单、出借依据链
  planning.mjs             占用时间线、承诺状态、迟到情景
  engine.mjs               LedgerApp：全部业务操作与 recover/dispose
  drill.mjs                真实双机剧本编排与报告渲染
  index.mjs                编程接口 barrel
ledger-*.test.mjs          8+5+1+1+1+1 项测试（数学/流程/CLI/双机演练/持久化）
```

运行测试：`npm test`（Node 22 内置 test runner，无外部依赖）。
