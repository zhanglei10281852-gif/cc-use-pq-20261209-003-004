# 通风控制器台架取证

设施运维员可以用本项目复核社区养老站和托育点的合成通风控制试次。台架从项目内的样本源码构建 Linux ELF 控制器和两个策略库。两种库在整个试次都已加载。试次记录包括实际选中的策略、风机占空比、来源制品、台架世代、诊断口径与观测质量，供验收和复查。站点、工况和阈值仅适用于台架。

项目自建两代诊断台架，分批升级期间可以在同一个归档目录中混用两代制品的记录：

- `legacy`（第一代，默认）：原公开验收范围 `vent-commissioning/1`、案卷模式 `vent-trace/case-1`、帧 ABI 1（40 字节）。它的现场记录能说明阻滞时是否进入内置保底策略 `local_reserve`，但从无观测质量字段。旧记录永远按当时公开的规则解释，历史案卷只需当时可核对的事实即可继续读取、核对与回查。
- `next`（第二代，供应方新固件）：验收范围 `vent-commissioning/2`、案卷模式 `vent-trace/case-2`、帧 ABI 2。帧在原 40 字节宽度内新增两个字段：偏移 28 的 `quality`（`0=unknown` 信号不可用、`1=valid` 观测有效、`2=invalid` 观测不可靠）和偏移 30 的 `basis`（诊断口径代码；`1` 对应已登记的 `vent-diagnosis/blockage-2`，其他代码原样保留为 `unrecognized:0x....`）。

两代台架都由本项目在隔离临时目录用同一套 GCC/readelf 工具链从 `fixtures/native/` 源码构建；`quiet.so`、`fresh.so` 两代字节一致，控制器分别为 `controller`（旧）与 `controller-next`（新），角色名仍为 `controller/quiet/fresh`，因此进程身份、映射、帧与入口字节取证管线对两代同样适用。

## 运行环境

使用 Linux x86-64、Node.js 22.23.4、npm 10.9.9、GCC 12.2.0、GNU Binutils 2.40。项目使用 Node.js 内置模块。测试、构建、运行均可离线执行。当前用户需要能通过 Linux procfs 读取自己创建的直接子进程的映射和内存。工作目录和归档目录使用支持硬链接的本机文件系统。

```sh
npm run build
npm test
npm run acceptance
```

`npm run build` 同时为两代台架核对本项目解析的 ELF 标识和符号能与 GNU readelf 对应。每次采集在隔离的临时目录构建和运行项目内的样本，完成后清理。`npm run acceptance` 用同一组 `normal` 与 `blocked` 工况分别运行新旧制品，并额外注入新固件的观测不可靠、质量未知与诊断口径未识别三种缺口场景。

## 操作

```sh
node src/cli.js inventory [--generation legacy|next]
node src/cli.js run --store work --id morning --site nursery --condition normal
node src/cli.js run --store work --id noon --site nursery --condition blocked --generation next
node src/cli.js run --store work --id gap --site nursery --condition blocked --generation next --quality invalid
node src/cli.js run --store work --id unknown-basis --site nursery --condition blocked --generation next --basis unknown
node src/cli.js show --store work --id morning
node src/cli.js attest --store work --id morning
node src/cli.js list --store work
node src/cli.js coverage --store work --anchor morning
node src/cli.js roster --store work [--generation legacy|next]   # 值班表/复验队列；duty 是别名
```

`run` 接收 `nursery` 与 `residence` 两种站点，工况为稳定进风 `normal`、入口冷风 `draft`、风道阻滞 `blocked`。`--generation` 接受 `legacy/old/v1` 与 `next/new/v2/supplier` 等别名，缺省为 `legacy`，保证旧用法不变。`--quality valid|invalid|unknown` 与 `--basis recognized|unknown` 只通过环境变量注入第二代固件的故障场景，不改变工况集合与检查点协议；旧控制器忽略这些变量。启动阶段和工况稳定后的阶段各记录一次。采集会核对控制器进程身份、执行地址所在映射和函数入口字节。读数中的温度为 0.1 ℃，占空比为百分数。相同 ID 的归档只能提交一次。采集失败通过标准错误返回，试次可以更换 ID 或在无已归档记录时重试。

试次结论有 `accepted`（通过）、`expected-reserve`（该阻滞工况允许设备使用内置保底策略）和 `review`（待人工复查/复验）。通过和待复查均是成功完成并归档的业务结果。

### 两代记录的判定口径

- 旧版记录完全沿用原规则：启动阶段用 `quiet_profile`；`normal` 用 `quiet_profile`，`draft` 用 `fresh_profile`，`blocked` 用控制器 `local_reserve` 且 `obstructed=true`，并按站点占空比窗口核对。旧 `blocked` 的结论始终是 `expected-reserve`，`show --id` 回查的结论与字段保持不变。
- 新版记录在相同的提供者、标志与占空比规则之外，增加诊断判定 `verdict.diagnostic`：
  - 观察到阻滞、已使用保底、质量信号 `valid` 且口径已登记：`blocked` 仍为 `expected-reserve`，表示新增质量验收项一并满足；`normal` 为 `accepted`。
  - 质量为 `invalid`（当时观测不可靠）或 `unknown`（质量信号不可用）：即使记录中实际策略仍是 `controller/local_reserve`（`diagnostic.reserveUsed=true`，采集证据原样保留），结论也降级为 `review`，concern 代码为 `SETTLED_QUALITY`（`observed` 为 `invalid` 或 `unknown`），`diagnostic.missingEvidence` 含 `observation-quality`，必须复验；不得据此认定新增质量验收项已满足。
  - 诊断口径代码无法确认：结论为 `review`，concern 代码为 `SETTLED_DIAGNOSTIC_BASIS`，`diagnostic.basisRecognized=false`，`missingEvidence` 含 `recognized-diagnostic-basis`。
- `roster`（别名 `duty`）把所有需要复验的试次按 `observation-unreliable`、`quality-unavailable`、`unrecognized-basis`、`manual-review` 分类列出，并给出原因代码与缺失证据；任何缺口都不会被填成正常。

`show` 会核对归档摘要及证据内部一致性。摘要用于检测损坏。对印章完好但诊断口径未登记的报告，`show` 仍以退出码 0 返回 `{status:"unrecognized-diagnostic-basis", recognized:false, diagnosticBasis, missingEvidence:[...]}`，让现场看出缺了哪项证据；印章损坏或 JSON 非法仍按错误返回。`attest` 使用与该记录同代的当前台架制品复核历史记录中的映像、符号地址和字节；两种复核的输出各自保留明确的失败原因。

`compare --store DIR --baseline ID --candidate ID` 对同站点、同工况、同制品、同规则两次试次比较可观察差异。动态装载绝对地址用于查证，比较采用映像相对地址和制品身份。`list` 支持 `--after` 游标及 `--limit`。坏记录在列表中可见；印章完好但口径未识别的记录以 `unrecognized` 项出现。

`coverage` 基于参照试次的制品清单与规则版本（`scope.generation/policy/schema`）归集两个站点的验收覆盖：旧锚点只按 `vent-commissioning/1` 与旧制品清单归集，新锚点只按 `vent-commissioning/2` 与新制品清单归集；另一代记录以 `different-image-set` 或 `different-policy` 排除并在 `excluded` 中可见。新代阻滞试次若带质量缺口，会进入对应槽位的 `underReview`，槽位处置为 `review`，不会被同组的通过记录掩盖。待复查记录继续可见，即使同组另有通过记录。发现无法读取的记录或达到 `--cap` 扫描上限而还有未扫描数据时，覆盖结论为 `undetermined`；口径未识别的印章报告单列于 `unrecognized`，不计入任何资格范围。

程序的成功结果以 JSON 输出到标准输出，错误输出到标准错误。退出状态 64 表示参数错误，66 表示记录不存在，73 表示编号已占用，1 表示其他运行错误。通过和待复查均是成功完成并归档的业务结果。
