# ArkTS 代码异味重构与验证工具

**从 GitHub 下载源码时**，选择 `main` 分支。当前交付版本为 **0.6.0**，支持自动同步和锁定批测仓库。解压源码后，在仓库根目录用 Node.js 22 或更高版本执行以下命令，生成可安装的 Skill 及批测附件。

```powershell
npm ci
npm run package:skill
.\releases\run_batch_100.ps1 -SkillDirectory .\releases\arkts-smell-refactor -ListOnly
```

在 `releases/arkts-smell-refactor/package-manifest.json` 中核对 `version`。更新源码后请重新打包。批测时使用本次生成的 Skill，避免加载本机已安装的旧版本。批测参数和版本复现方式见第 8 节。

**安装 Skill（Windows）：** 下载发行 ZIP → 完整解压 → 双击根目录的 **install.bat** → 重启 DevEco Code，在业务工程中加载 arkts-smell-refactor。需要 PATH 中可用的 Node.js **20.19+**；缺失或版本过低时会提示并结束。已有安装会自动备份升级，保留工具设置。安装和运行使用批处理及包内 JavaScript，**无需 TypeScript、npm 或开发仓库**。详见 [安装向导](skills/arkts-smell-refactor/INSTALL.txt) 和 [Skill 使用说明](skill-adapter/README.md)。

[Skill 对话方案（试验版）](skill-adapter/README.md) 由外层 DevEco Code 调度重构和返修子 Agent，共享后端提供编辑副本、验收、独立审查及应用/回滚。目标工程由当前目录或 --project 选择；流程首先预检，缺少 SDK、工具或审查模型配置时报告并终止。

Skill 在每轮验收完成后回收构建缓存，外层在所有子任务停止且不再返修时执行 `finish --task <taskHandle>`，回收重复工程副本。保留一份完整基线、候选前后内容、未验收草稿、日志及应用/回滚事务；结束后的候选仍可查看、复验和应用。强制退出可能留下待清理材料；超时或残留运行状态不能确认进程停止时会保留并报告，详见 [任务收尾](skills/arkts-smell-refactor/references/cli.md#任务收尾与保留材料)。

`deveco-plugin/` 包含 DevEco Studio 的 Java 插件，`opencode-plugin/` 包含 DevEco Code／OpenCode 的原生终端工作台。两者均通过 Node JSONL 桥接调用共享后端。以下命令用于源码开发及后端 CLI；TUI 的配置、`/arkts` 入口、候选 Diff、确认应用及回滚流程见 [TUI 使用说明](opencode-plugin/docs/usage-and-validation.md)。

## 1. 安装和启动

需要 Node.js **22 或更高版本**（官方构建 CLI 的运行要求）。

在本工具仓库根目录执行：

```sh
npm install
npm run build
```

首次保存包含待重构仓库的总目录：

```sh
npm run cli -- configure --workspace "D:/ROG/Documents/harmonyos/test_supplement"
```

然后检查外部工具是否可找到并启动：

```sh
npm run cli -- doctor
npm start
```

看到粘贴提示后输入完整 JSON，程序会自动开始。无需安装全局命令，也不用给本项目单独配置 PATH。

### 测试部门验收：用带回滚的入口跑 100 条样例

**验收统一使用 `npm run batch:rollback`。** 从本工具仓库根目录执行，`--workspace` 指向各样例仓库的上一级目录（例如该目录下直接包含 `applications_photos` 和 `agc-template-market-harmonyos-demos`）。先执行上面的安装、构建命令，再选用对应平台的路径。

```sh
# macOS / Linux
npm run batch:rollback -- --workspace "/path/to/arkts-code-smell/repos"
```

```powershell
# Windows PowerShell
npm run batch:rollback -- --workspace "D:\arkts-code-smell\repos"
```

此入口用内置的同一份 100 条清单，默认开启 Linter。每条从样例仓库的**当前本地内容**复制源码、测试和资源到独立临时目录，按现有验证副本规则跳过依赖缓存、构建产物和符号链接。返修也在本条副本中完成。通过、失败或阻塞后均丢弃该副本，原仓库不接收候选改动。开始验收前先准备好对应版本的样例及配套测试，此前原地批跑已写入的改动需要单独核对。

- **核对运行方式**：启动时会打印“逐条隔离并回滚”。`runs/<批次>/manifest.json` 和 `summary.json` 中 `batchSourceMode` 应为 `isolated-copy`，`runtimeSha256` 标识本机实际执行的 JavaScript 构建。各样例目录的 `batch-rollback.json` 记录输入工程、目标文件初始哈希及副本清理状态。反馈问题时请一并附上批次清单和该条的日志、候选补丁、结果。加 `--dry-run` 可只检查清单。
- **原地开发入口**：`npm run batch` 会将允许的候选改动同步到样例仓库，后续门禁失败后也会保留这些改动。同工程的后续样例可能继承前一条的结果。独立验收请使用上面的 `batch:rollback`。
- **Windows 按异味分组或重跑指定序号**：使用第 8 节的 PowerShell 快照回滚脚本，并显式传入 `-LinterMode required`。

## 2. 外部工具和工作区

重构/评审使用本机 DevEco Code（`deveco`）。**build 门禁使用该 DevEco Code 安装中自带的官方 `@deveco/deveco-cli` 执行 `devecocli build`**，通过所选 DevEco Code 的 npm 安装位置解析 CLI，不单独搜索 `devecocli`、`hvigorw` 或 `ohpm` 的 PATH，不回退旧构建入口；没有完整 CLI/平台实现包时明确 BLOCKED。其底层 SDK、Java 和官方构建工具仍需安装，由官方 CLI 定位，不表示这些工具已经内置到 refactor。

Build 和 Linter 均复用所选 DevEco Code 安装中的官方 CLI，不需要额外配置检查器命令或路径。当前 CLI 1.3.4 没有独立的 `devecocli test` 命令，不能用 build/run 冒充测试。**普通 test 门禁复用本轮成功 build 实际使用的 SDK、Node、Hvigor 和 Java 环境，不再从 PATH 独立选择 hvigorw/ohpm。** 平台通过仅观察子进程启动的 Node preload 捕获官方 CLI 的真实 Hvigor 命令和允许记录的环境变量，不修改官方 CLI 安装，不调用它未公开的类/函数，也不记录完整环境、签名密码或构建参数。捕获信息与当前任务、工程、CLI、验证副本和 build runId 绑定；构建失败、环境未能确认、路径失效或无当前成功构建证据时测试明确 BLOCKED，不能回退另一套 SDK。多 SDK 的选择仍由本次官方 CLI 决定，不因测试失败就随机切换环境。Runtime Smoke 是额外的专用诊断，目前仍沿用独立 hvigorw/ohpm 配置，不属于此处的普通测试入口。

`doctor` 不再要求独立的测试 Hvigor/ohpm PATH，也不输出 HomeCheck 条目或外部检查器路径；内置检测包缺失时才提示重新 `npm ci`。它是安装完整性检查，不能代替实际登录、SDK、签名、网络或设备验证。插件明确配置 Studio 时会传递官方 `DEVECO_CLI_STUDIO_PATH`；没有配置时使用官方 CLI 的安装发现方式，不在本仓库硬编码任何电脑的路径。本项目本身无需加入 PATH。

DevEco Code 测试版 `@deveco-test/deveco-code@0.1.0-TD.52`（以及正式版 0.2.5）的重构、修复和评审调用使用 `deveco run ... --format json --auto`；`--auto` 自动批准未被明确拒绝的权限，不覆盖用户配置中的拒绝规则。TD.52 的部分依赖要求 Node.js ≥22，使用该测试版时请使用 Node.js 22 或更高的受支持版本。升级后若提示 `Review the product agreements`，请先自行打开 DevEco Code 阅读并确认协议，或运行 `deveco auth consent` 交互确认；本工具不会代替用户接受协议，未确认时记为 BLOCKED，而非重构 FAIL。自定义旧配置中的 `--dangerously-skip-permissions` 也需要改为 `--auto`。后端修改后运行 `npm run build` 再启动。

模型默认交给本机 DevEco Code 自行选择：重构、返修、评审及评审格式修复都不自动添加 `-m/--model` 或 `--variant`，不写死模型名称，不禁用任何 provider，也不注入厂商专属的推理档位参数。工具安全边界和每轮内部验证限制保持不变，不修改本机 DevEco 配置文件。需要主动覆盖时，使用 `--refactor-model` / `--review-model` 和对应的 `--refactor-variant` / `--review-variant`；显式参数优先于 `ARKTS_REFACTOR_MODEL` / `ARKTS_REVIEW_MODEL` 等环境变量，两者都未设置时使用 DevEco 本机配置。执行记录中的 `requestedModel: null`、`modelSource: deveco-local-config` 表示平台未指定模型，不代表没有使用模型，也不冒称已确认实际模型。模型/provider 不存在属于启动环境阻塞（BLOCKED），不会启动代码修复循环。

TD.52 自动生成的 `.homegraph/` 数据库、锁和日志作为运行缓存处理：不复制到隔离/验证副本，不参与生产变更比较，也不回写原仓库；这不放宽测试、构建配置等文件的修改边界。如果 Agent 内部命令报 `@deveco/deveco-cli-common` 缺失，切换到 Node.js ≥22 后执行 `npm install -g @deveco-test/deveco-code@0.1.0-TD.52 --include=optional` 补齐官方可选依赖。仅升级 Node 并不会自动修复先前的全局包安装。

**HomeCheck 固定使用本仓库自带的 npm 包** `@arkts-refactor/homecheck-runtime@1.1.0`。制品保存在 `vendor/arkts-refactor-homecheck-runtime-1.1.0.tgz`，安装后位于 `node_modules/@arkts-refactor/homecheck-runtime/`。其中包含 HomeCheck 0.9.9-rc.26、ArkAnalyzer 1.0.92、ArkTS 解析器、自定义规则、既有补丁、范围外告警过滤和全部运行依赖。完整规则提交和指纹可在包内 `runtime-manifest.json` 查到。

命令行、DevEco Studio 桥接后端和 OpenCode 桥接后端均使用该包，不再查找工作区、当前目录或 PATH 中的 HomeCheck。旧的 `ARKTS_REFACTOR_HOMECHECK` 和插件 `homecheck` 路径设置不再参与选择，避免误用另一台电脑或旧版本的扫描器。

扫描由当前 Node.js 直接启动包内 `scan.cjs`，规则直接加载，不在扫描期间调用 npm、联网下载依赖、Git、CLOC、F1 或性能面板。包本身是跨平台 JavaScript，不打包平台专用 Node 可执行文件；需要本机已安装受支持的 Node.js。当前只支持四类 ArkTS 异味，不启用 ArkAnalyzer 可选的 C++ 原生解析器。ArkTS SDK 如存在则从 DevEco 环境/工具安装位置发现，不在包中保存本机 SDK 绝对路径。

依赖不完整时明确报 BLOCKED，并提示重新运行 `npm ci`，不会回退到本机其他 HomeCheck。包可只读安装；临时配置、报告和日志都写入本次任务输出目录。报告包含版本和已加载规则列表，缺少目标规则、Scene 失败、规则执行报错、文件数不符或报告缺失都不能当作“没有异味”。

工作区结构例如：

```text
test_supplement/
├─ agc-template-market-harmonyos-demos/
└─ applications_settings/
```

`--workspace` 指向这层总目录。实际 Harmony 工程从目标文件向上查找 `build-profile.json5` 和 `hvigor/hvigor-config.json5`，不把包含多个应用的仓库根目录直接当作可构建工程。

默认工作区优先级：命令行参数 → `ARKTS_REFACTOR_WORKSPACE` → 用户配置。用户配置保存在 Windows 的 `%APPDATA%/arkts-smell-refactor/config.json`，或 macOS/Linux 的 `$XDG_CONFIG_HOME/arkts-smell-refactor/config.json`（未设置时为 `~/.config/...`）。可沿用原来保存的工作区设置。

Instrument Test 需要可用设备/模拟器及工程要求的签名配置。工具不会因为只编译成功、设备未连接、报告为空或复用了旧报告而判测试通过。

在仅连接一台本地 HarmonyOS 模拟器时，可在启动 DevEco Code 或批跑脚本前设置 `$env:ARKTS_EMULATOR_UNSIGNED = '1'`，启用无签名设备测试。普通真机测试仍需工程签名。该模式只修改验证副本，启动实际测试前再次核对 HDC 目标，并要求本轮安装、用例和设备完成证据。当前仅支持经过验证的 Hvigor OHOS 插件 6.22.2 实现，按覆盖任务文件摘要识别，允许 SDK 安装在任意位置。其他实现应使用签名模式。用 `$env:ARKTS_EMULATOR_UNSIGNED = '0'` 恢复默认行为。

## 3. 输入格式

交互输入接受单条对象，或由这些对象组成的数组。`prepare --dataset` 接受标准数组文件。

```json
{
  "filePath": "demo/entry/src/main/ets/model/OrderVM.ets",
  "sourceProject": "demo",
  "commitHash": "仅保留为元信息",
  "messages": [
    {
      "line": 31,
      "column": 3,
      "severity": "SUGGESTION",
      "message": "Method 'getTotalCash' is feature-envious toward 'OrderInfo' (ATFD=5, LDA=0.00, CPFD=1).",
      "rule": "@extrulesproject/feature-envy-check",
      "rangeStart": 31,
      "rangeEnd": 39
    }
  ]
}
```

每条 `messages` 展开为独立任务。直接针对本机当前代码重构，不自动 checkout、commit 或恢复到 `commitHash`。支持 Feature Envy、Long Method、Switch Statement、Code Clone，以及已有的 `formal/god-class` 和 `formal/directory-cycle` 分析输入。架构类任务所需的 `analysisContext` 会原样保留。

克隆消息中的关联文件及范围也会解析；测试类别以真实工程测试注册情况为准，数据集的 `testKind` 仅是输入元信息，不会用它跳过应执行的测试。

## 4. 执行流程

1. 解析数据集，生成统一 `task.json`。
2. 纯静态分析公开接口、生产调用点、响应式状态和异味专项结构，生成风险与约束。
3. 生成提示词；复制不含测试代码的生产工作区，调用 DevEco Code 重构 Agent。
4. 检查修改边界，拒绝删除和非授权修改；回写允许的生产源码、模块 `Index.ets` 和生产资源，保存修改前基线及完整 diff。
5. 并行运行异味复检、构建、公共契约检查（若启用）和 Linter（若 required）。任一失败即取消仍运行的同组任务。
6. 前面通过后，顺序运行风险触发的 Runtime Smoke（若启用）及测试。测试依赖构建完成，避免同时使用同一 Hvigor 工程。
7. 所有必需门禁通过后，启动独立只读 Review Agent。
8. 可归因于本次修改的失败生成失败分析，再调用同一类重构 Agent 做定向修复，最多 **3 次修复**。修复从当前已修改的代码继续，随后重新执行验证。

五层验收仍是：**异味消除、编译、测试、Linter、语义 Review**。公共契约和按风险触发的 Runtime Smoke 是额外验证，不是替代测试。

自动测试选择在重构前按“原文件 + 所属 class/struct + 方法名及参数签名”保存接口身份，通过测试导入、别名/重导出、接收对象类型和方法调用，以及可解析的辅助函数调用，关联实际注册的 suite。同一生产文件的不同方法、不同 Local Test 文件或不同 suite 可以分别选择；同一个 suite 内的全部用例仍一起运行，不只选单个 `it`。如果本地和设备测试都有明确接口关联，则两者都运行，不能为了避免签名而跳过设备测试；同名但没有原接口关联证据的测试记入排除记录，不声称已证明不存在间接覆盖。这是有界静态匹配，不是完整跨语言/UI 事件调用图；没有明确匹配时仍回退到同文件/模块的可用测试，不凭数据集 `testKind` 跳过设备测试。

Code Clone 同文件多个实例按各自所属方法合并选测。若已找到直接接口测试，同模块、按目标文件命名的已注册设备测试中，`it` 用例名等于某个克隆成员名或以 `成员名_` 开头的套件也会完整运行。计划用 `declared-device-case` 单独记录这种用例命名依据，便于区分直接调用和 UI 间接覆盖。

Code Clone 专属分析器为已确认同一宿主的 UI 克隆补充 `reactiveExtraction`：原 `ForEach/LazyForEach` 数据源、宿主字段或成员形参的声明位置、装饰器及宿主内直接读取/疑似写入位置，同时传入重构与评审提示词。宿主状态与形参混用时，优先保留原数据源读取及外层容器，抽取共同子项或事件实现。这是有范围限制的词法证据，不追踪别名、外部写入、框架更新及模板插值；未发现直接写入不能证明状态不变，也不能作为按值传参等价的依据。

专属分析器还会定位包含检测片段的完整 UI 节点及修饰符链（限 100 行、6000 字符），保持检测器原范围不变。同步事件中的同形配置调用若带内联回调和直接字段写入，`eventExtraction` 提供完整调用原文、同宿主候选位置及各自写入差异，优先提示保留 UI 原位、抽取普通成员 helper；不会仅因片段位于 `build()` 就统一推荐 `@Builder`。每组最多展示 8 处候选、每次最多 2 组；形态一致不代表配置值或行为等价，异步及无法解析的情况保留原建议。

完整节点内的非 ASCII 短文案附带原行列和等值 Unicode 源码转义，帮助 Agent 直接复制原值。评审材料中的 `review-literals.json` 比较前后生产快照的短字符串解码值，提供缺失/新增值、位置和可能的码点替换；允许重复实现合并、换引号及等值转义。模板、拼接及正则歧义不求值，证据有明确数量上限。该对照仅辅助 Agent 自查与独立评审，不自动修改代码、不改变门禁判定；值集合一致也不能证明调用顺序、次数或语义等价。

原计划保存在 Agent 工作区之外的 `baseline-test-plan.json`，包含接口身份、匹配依据及测试文件哈希；重构和每轮 Loop 后沿用，不根据改名/提取后的代码重新猜测测试。新增跨模块源码仍补充相应测试。原任务、已选测试内容或注册关系变化时记为 `TEST_PLAN_STALE`，不能复用旧证据。每轮实际计划、排除记录和覆盖缺口写入 `test-plan.json`。仅完整 SDK 原始字符串断言模板会按模板规则排除，显式指定测试任务不应用自动选择与模板排除。设备安装 ABI 不匹配记为 `BLOCKED / DEVICE_ABI_MISMATCH`，不进入代码修复 Loop；真实断言失败仍为 FAIL。

原计划还冻结 `uiCaseEvidence`：已选设备用例通过 `ON.id` 查询，或通过本文件直接转发到 `waitForComponent(ON.id(parameter))` 的函数，访问目标生产组件的静态 ID 时，保存用例名、UI ID、源码位置和哈希。ID 必须在应用生产源码中唯一，用例名必须在该作业内唯一；不借用 hooks、其他用例或普通字符串中的 ID。归因前核对原任务和测试哈希，按失败用例逐条关联；模块兜底测试也可进入返修，但同轮含无关失败仍不放行。动态 ID、嵌套回调和未解析 helper 保守不建立关联；此证据不改变测试选择，也不证明失败一定由重构引入。

每条异味默认总执行上限 **1200 秒**，包含 Agent、门禁、修复和 Review；达到上限终止当前进程树并记录超时。重构和返修 Agent 完成编辑与源码自查后，可在隔离工作区调用 `build_project` 或 `arkts_check`（新版对应 `devecocli build` / `devecocli check arkts`）做必要内部验证；提示词要求每轮合计最多两次，首次通过即停止，只有明确属于本轮修改的错误才修复并追加一次。环境或签名失败立即交回。完整的平台门禁仍执行，Linter 按 required/skip 配置；skip 时不为纯风格问题补跑或返修。网页与 `skill` 入口继续禁用；只读评审及 JSON 格式修复仍禁用内部构建/检查工具。

首次内部验证的交接要求同时前置到 Agent 启动指令：完成全部编辑和源码自查后，选择 check 或 build 之一，bash description 使用 `ARKTS_FINAL_CHECK`，成功后交回，避免 check 通过后继续 build。运行器仍要求本会话、真实 CLI 成功元数据、覆盖所有已观察到的源码编辑和独立验证步骤；没有标记不会自动终止 Agent，但成功的未标记检查会保留编辑状态，使后续显式收尾有效。失败或证据不完整的检查仍需新编辑后才能通过复验交接。

测试期间，Hvigor 的 stdout/stderr 按行脱敏后实时写入 `test-attempts/<轮次>/<作业>/hvigor.log`，并转发到 `test.log`（返修轮为 `test-repair-N.log`）。同目录 `progress.json` 保存阶段历史、时间、最后输出时间和报告快照路径；已生成的 `test_result.txt`、`coverage.log` 每 0.5 秒采样保存，子进程正常退出前也会最后采样一次。

每个测试作业另设以下阶段时限，按已确认的完成标记推进，重复输出不会重置计时；整条任务剩余时限更短时，仍以整条任务时限为准。可用对应环境变量设置正数秒值。

| 阶段 | 开始依据 | 默认时限 | 环境变量 |
|---|---|---:|---|
| `preparing-test` | 启动该测试作业的 Hvigor | 300 秒 | `ARKTS_TEST_PREPARE_TIMEOUT_SECONDS` |
| `awaiting-install` | 当前测试模块 `ohosTest@SignHap` 完成 | 90 秒 | `ARKTS_TEST_INSTALL_TIMEOUT_SECONDS` |
| `awaiting-test-result` | 安装完成，或已读到测试运行记录 | 300 秒 | `ARKTS_TEST_EXECUTION_TIMEOUT_SECONDS` |
| `collecting-results` | 设备执行结束标记，或 Local Test 汇总出现 | 60 秒 | `ARKTS_TEST_COLLECT_TIMEOUT_SECONDS` |

阶段名表示最后确认的进度，不能仅凭 `awaiting-install` 判断具体卡在安装还是安装前的设备命令。没有对应标记的阶段沿用之前的计时。阶段超时终止 Hvigor 进程树，记为 `BLOCKED / TEST_PHASE_TIMEOUT`，不进入代码返修。外层总超时强制结束门禁时，由仍在运行的外层 Runner 将未完成的测试索引收尾为 `BLOCKED / TEST_GATE_TIMEOUT`，保留已通过作业及最新快照，避免遗留 `RUNNING`；终止整个 Runner 进程不在此保证内。本地实验脚本仍按预运行快照回滚源码。

## 5. 各层如何判断

- **异味**：当前 Node.js 调用内置包的 `scan.cjs`，只扫描当前目标和本任务修改/新增的生产文件；使用独立本轮报告。判断原符号（含 `%AM序号$外层方法` 匿名名称）及本次变更方法的异味，不能直接复用数据集旧行号去判断别的方法。扫描工具错误是 BLOCKED，实际异味残留是 FAIL。
- **构建**：在 `v/` 下的验证副本调用所选 DevEco Code 自带的官方 CLI，显式指定模块，例如 `devecocli build --product default --modules entry@default hotel@default`。选择当前 product 对应的全部 HAP 入口/特性模块，并补充本次涉及的库模块；纯库工程构建库模块产物。根据 `src/main/module.json5` 和 targets/applyToProducts 解析，不靠模块名猜类型。**不能只传 `--product default`**：那会切到 `assembleApp`，额外校验整个应用包的卡片截图等资源，扩大原 HAP/模块编译验收范围。本门禁不声称已完成整包发布校验。依赖安装、同步和底层构建由 CLI 管理，不另找 hvigorw/ohpm。product、模块类型或 target 无法可靠确定时明确阻塞。必须同时有退出码 0 和官方 `Build completed successfully` 标记，帮助输出或缺少证据不能算 PASS。`build-evidence.json` 记录版本、命令、模块范围、工作区及判定。Agent 不得自行修改签名、wrapper 或依赖配置。
- **公共契约**：保存模块导出和公开成员签名，比较是否删除或不兼容变更。
- **测试**：解析 `build-profile.json5` 和 `List.test.*` 注册链；优先沿用重构前原接口关联的 suite，也能查找别的宿主模块；无法精确匹配时保守回退。每次先清除副本旧报告，必须有新生成的 Hypium 用例和完整汇总，Instrument 还要求设备完成标记。beforeAll 找不到测试宿主属于 BLOCKED，不冒充业务断言失败。
- **Linter**：仅判断本任务变更行引入/触及的诊断，不因文件里别的既有诊断判失败。提示词读取最近的项目风格配置，并展开 `ruleSet` 继承的显式风格规则，把 `semi`、`naming-convention` 的私有成员前导下划线、`avoid-overusing-custom-component-check` 等转成可执行的生成检查；存在 `overrides` 条件覆盖时不猜生效选择器。摘要不是完整生效配置，仍需实际 Linter 判定。
- **Review**：优先读取集中评审材料（`review-agent-prompt.md`：变化文件前后精确路径与 SHA-256、完整 diff、完整前后源码、风险清单和机械门禁摘要），只有 `inline=false` 的材料才按精确路径补读；不访问原项目、不读测试、不重复运行工具。材料损坏时输出 `REVIEW_PACKET_BLOCKED` 并中止，不启动模型。UNCERTAIN/无有效 JSON 记为 BLOCKED，不能借用旧评审 PASS。

测试的实际子进程命令格式如下，模块和 suite 由原接口测试计划自动生成，在隔离副本执行，并不是让使用者手动运行：

```sh
# Local Test；以下为 RechargePage 的实际参数示例
"<build使用的Node>" "<build使用的hvigorw.js>" --no-daemon test -p module=book_person -p coverage=true -p scope=RechargePageTest -p product=default

# Instrument Test；模块名和套件名由计划替换
"<build使用的Node>" "<build使用的hvigorw.js>" --no-daemon onDeviceTest -p module=模块名@ohosTest -p coverage=true -p scope=套件名 -p product=default -p ohos-debug-asan=true
```

普通测试沿用成功构建已准备的副本依赖和 product；缺少依赖准备标记时阻塞，不再临时找另一套 ohpm。`build-evidence.json` 的 `toolchain`、`build-toolchain/<runId>/` 和 `test-toolchain.json` 保存实际环境与关联构建标识。旧运行记录不含这些证据，不能凭旧日志推测 SDK，需要重新构建。没有可精确指定的 suite 时，保守回退会省略 `scope` 参数并记录原因；本地测试要求本轮 Hypium 用例/汇总，设备测试还要求本轮设备执行完成证据，不能只凭 `BUILD SUCCESSFUL` 判定通过。Hvigor `00303312`／对应 SDK 路径不可用错误记为 `BLOCKED / TEST_SDK_UNAVAILABLE`，不作为业务断言失败或进入代码返修。

设备、签名、下载、网络、工具缺失或总超时通常不能通过修改生产代码解决，不进入代码返修。失败分析保留阶段、分类、归因证据、具体文件/位置和可否修复。

候选出现非环境类构建错误时，工具在独立副本中恢复本任务开始时的代码与资源，以相同 CLI、product 和模块参数编译。基线通过、候选失败记为 `INTRODUCED_BUILD_FAILURE`。两者都失败时，只有本轮改动行上可定位的新增编译错误允许定向修复，分类为 `ADDITIONAL_BUILD_ERRORS`。相同的基线错误继续记为 `BLOCKED / BASELINE_BUILD_FAILURE`。快照或基线执行证据不足记为 `BLOCKED / BUILD_BASELINE_UNAVAILABLE`。可在 `build-baseline-evidence.json`、`build-evidence.json` 及 `failure-report.json` 核对具体原因。

复测时还可以用以下证据定位失败阶段。

- 测试计划优先执行重构前冻结的目标套件。测试包解包失败、全套用例均停在宿主 `beforeAll`、以及产品断言失败分别记录。候选断言失败或测试源码编译错误可触发同一作业的基线对照，候选和基线各自的日志都保留。同案同错记基线阻塞，对照不可用或结果不一致时保留候选失败并停止无依据的代码返修。
- 首轮没有生产改动时，平台使用内置 HomeCheck 复核目标。目标未复现记为 `INCOMPLETE`，扫描无法确认记为 `BLOCKED`，目标仍存在且零改动记为 `FAIL`。移动代码产生的 Linter 告警会与同文件、同配置的基线报告比对，超出基线次数的同类告警仍会拦截。
- 评审记录 `EPIPE` 时，只有完整、正常结束且语义自洽的评审消息才能用于判定。无法确认结果时只重试只读评审，用尽后记为 `REVIEW_RESULT_UNAVAILABLE`。明确的语义失败仍进入定向修复。
- 对仅有 `@hw-stylistic/max-len` 告警的普通单行函数调用，工具会校验文件哈希并尝试在实参逗号处换行，成功后重新执行门禁。复杂语句或混合告警走常规返修。

## 6. 输出和结果含义

每批写入 `runs/YYYYMMDD-HHMMSS/`：

```text
input.json                         本批输入
summary.json                       整批结果和总耗时
feature-envy-0001-getTotalCash/
├─ task.json                       标准任务
├─ risk-report.json                完整静态风险
├─ review-risk.json                评审需要的语义风险
├─ effective-config.json           自动发现工具后的实际配置
├─ refactor-prompt.md               原始重构提示词
├─ refactor-agent-prompt.md         实际传入 Agent 的提示词审计副本
├─ refactor-workspace*/             无测试的重构工作副本
├─ refactor-changes.json            本任务生产修改清单
├─ baseline-production/            修改前代码
├─ current-production/             修改后代码
├─ review-context-production/      直接和传递生产依赖
├─ review-diff.patch                修改对比
├─ homecheck-report/               各轮检测报告
├─ test-plan.json                   测试选择计划
├─ test-results.json                最新一轮测试证据索引
├─ test-attempts/                   分轮、分 suite 的不可混用证据
├─ failure-report*.json             失败分类与归因
├─ repair-prompt-*.md               定向修复提示词
├─ *.log                           各阶段日志
├─ gates.json                      最新一轮门禁
├─ review*.json                    语义评审
└─ result.json                     最终判定、历轮步骤和耗时
```

PASS 表示本任务全部必需验收通过；FAIL 表示已确认的重构/验证缺陷；BLOCKED 表示环境、证据或超时阻止有效判定；INCOMPLETE 表示缺少必需步骤。`result.json` 中早期 FAIL 可在修复成功后成为最终 PASS，应结合 `attempts` 看最终轮次。

## 7. 分步命令和自定义配置

只准备任务，不调用 Agent：

```sh
npm run cli -- prepare --dataset "positive.json" --workspace "D:/workspace" --output "runs/prepared"
```

执行一个已准备的任务：

```sh
npm run cli -- run --task-dir "runs/prepared/feature-envy-0001-getTotalCash" --config "config.local.json" --dry-run
npm run cli -- run --task-dir "runs/prepared/feature-envy-0001-getTotalCash" --config "config.local.json"
```

通常直接 `npm start` 即可，自动发现和生成命令。自定义模式可复制 `config.example.json`；其中 `REPLACE_WITH_HOMECHECK_ROOT` 必须换为本机目录。命令使用字符串数组可避免路径和空格问题。旧配置若含 `python -m arkts_smell_refactor...`，需要手动改成 Node 命令，平台不会执行兼容的 Python 后端。

自动替换的占位符：`{task_dir}`、`{task_file}`、`{risk_file}`、`{prompt_file}`、`{review_prompt_file}`、`{repair_prompt_file}`、`{project_root}`、`{workspace_root}`、`{target_file}`、`{backend_root}`、`{harmony_root}`。`project_root` 是数据集源仓库根；`harmony_root` 是最近可构建的 Harmony 工程。占位符只替换路径，不执行命令。

## 8. 发行包里的 100 条一键验证

完整解压 Skill ZIP，在包含 `run_batch_100.ps1` 的目录使用 PowerShell。需要 Node.js 22 或更高版本。自动下载需要 Git 和 GitHub 仓库读取权限。先验证输入，再配置 DevEco Code 和 SDK 并开始重构。

```powershell
.\run_batch_100.ps1 -RepoRoot D:\ar -PrepareOnly
.\run_batch_100.ps1 -RepoRoot D:\ar -Jobs 3 -NativeUI -SkipPreflight
```

| 方式 | 仓库选择 |
| --- | --- |
| 默认或 `-RepoMode Latest` | 未指定工作目录时，按范围只下载所需的 AGC、Photos、Settings 仓库。每次先查询各仓库的 main，按完整提交号检出，全批并发任务共用这一组版本。联网失败即停止。 |
| `-RepoMode Pinned` | 使用随包验证过的业务提交 AGC `5a9ce01e`、Photos `2136d479`、Settings `cfe51ff`，缓存齐全时可离线准备。 |
| `-RepoLock D:\results\batch-xxx\repos.lock.json` | 自动使用 Pinned，按上次批跑的完整提交号复现业务输入，要求清单样本和 Skill 源码摘要匹配。沿用原发行包，并显式指定所需范围、模型和并发数。 |
| `-Workspace D:\repos` 或清单中设置 `workspaceRoot` | 默认使用 Local，仅访问已有工程。显式选择 Latest 或 Pinned 可覆盖清单中的目录，不能同时传入 `-Workspace`。非内置仓库请使用 Local。 |

`-RepoRoot` 默认是用户目录下的 `.arkts-batch`。建议选空间充足的短路径。Git 对象保存在 `cache`，每批创建独立工作树。结束时回收干净的工作树，有未提交修改或待恢复事务时会保留。首次拉取可能需要数分钟。自动模式在原有计时开始前核对目标及克隆对端的固定片段，并用验收的测试选择逻辑检查业务测试。缺失时停止，详见批次目录的 `inputs.json`。即使使用 `-SkipPreflight` 也保留这项检查。单独使用 `-PrepareOnly` 只验证输入，不运行编译、设备测试或模型。`-ListOnly` 和 `-Recover` 不同步仓库。

每批生成 `repos.lock.json`，记录业务提交、工具版本、数据集和 Skill 摘要及运行参数。Local 的非 Git 目录没有可重放的提交号，未提交的本地修改也不会写入锁文件。数据集里的 `commitHash` 是历史标注信息。批跑沿用随包的 `batch-100.json` 和检测运行时，避免独立升级导致口径变化。可用 `-Dataset` 指定其他清单，`-SkillDirectory` 指定已安装的同版本 Skill。

Latest 会对比工具 main 和打包时的 Git 提交。源码 ZIP 缺少 Git 信息时会显示提交未知。需要升级时单独执行 `.\run_batch_100.ps1 -UpdateTool -RepoRoot D:\ar`，从官方工具仓库 main 新建源码副本并用 npm 构建，在输出的启动脚本路径运行新版本。已有 Skill 和当前工作区保持原样。

### 本地工程与预检示例

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force
.\run_batch_100.ps1 -ListOnly
.\run_batch_100.ps1 -Workspace D:/source-repositories -Jobs 3 -PreflightOnly
.\run_batch_100.ps1 -Workspace D:/source-repositories -Jobs 3 -ShowTrace
.\run_batch_100.ps1 -Workspace D:/source-repositories -Jobs 2 -NativeUI
.\run_batch_100.ps1 -Workspace D:/source-repositories -Jobs 2 -NativeUI -SkipPreflight
```

批跑默认依次核对所有样例的原始源码片段、编译所有原工程的当前产品、运行所有样例的重构前测试。第一步用固定的行正则和片段摘要核对数据集标注，代码克隆核对两端，跳过检测器。三阶段全部通过后，每条样例才启动一个 `deveco run` 会话。Skill 核对同一份源码和标注后导入目标，随后执行子 Agent 编辑、重构后异味检测、独立验收和应用回滚。源文件、测试、资源和配置的摘要在预检后及应用回滚时核验。即使尚未配置模型凭据也可用 `-PreflightOnly` 执行预检。

随包提供的固定源码片段与评测快照对应。自定义清单可以在每条样例中提供 `sourceFragments` 数组，先列主片段，再按标注顺序列克隆对端。每个对象须给出从 1 开始且含两端的 `start`、`end`，范围内的 `anchorLine` 及该行原文 `anchor`，以及以 LF 拼接范围内各行后按 UTF-8 计算的 SHA-256 `digest`。核对时忽略文件开头的 UTF-8 BOM 和 CRLF 与 LF 的差异。

批跑沿用数据集的计分函数。每条任务返回 READY 后开始计时，最终回滚核验结束。工作流给出按已用时间及历轮验收耗时计算的编辑建议预算，时间不足时优先处理已定位的阻断项。该提示不修改标准时限、宿主超时、验收项目或返修次数。

设备测试会检查本地原生库与设备 ABI，记录到 `test-abi.json`。已有多个独立 HDC 服务时，可在批跑进程中设置 `ARKTS_TEST_HDC_PORTS`（以逗号分隔的本地服务端口）。每个服务只能连接一台可用于测试的设备。优先使用当前服务，再按配置顺序查找匹配的服务，无签名模式仍只接受已验证的模拟器。没有匹配时保留实际安装结果，不删库、不跳过用例。设备应用崩溃时尝试从 FaultLogger 提取本轮新增、包名匹配的单份崩溃栈，保存到对应测试目录的 `application-crash.log`。诊断不可用时保留原失败结果。

`-Jobs` 默认 1，配置后允许独立工程同时构建或运行 Skill。同一工程的样例串行使用它的事务和构建缓存，同一模拟器按排队顺序一次执行一项设备测试。默认开启无签名模拟器测试，要求 HDC 能识别唯一模拟器且 Hvigor 插件版本受无签名模式支持。要使用工程签名，传入 `-Signed`。`-StartOrdinal` 和 `-EndOrdinal` 选择含两端的区间，默认处理全部 100 条。清单提交和实际 Git HEAD 分别记录，源码以传入的工作区为准。

免签批跑遇到 AAMS 连接占用或测试应用异常退出时，会检查唯一的本机测试模拟器。确认只剩原客户端已退出的 UiTest 守护进程后，持有设备锁重启模拟器，并重试该设备测试一次。Windows 使用原有启动参数重开占有 HDC 端口的 DevEco 模拟器进程。测试报告的 `deviceRecovery` 字段记录恢复结果及首次执行的回执，重试仍须提供实际通过的测试结果。

对 `runtimeOS: "OpenHarmony"` 的工程，可传入 `-OpenHarmonySdk` 或在当前会话设置 `OHOS_BASE_SDK_HOME`，指向包含 API 版本目录的独立 OpenHarmony SDK 根位置。编译和重构前测试使用同一份工具链环境回执。

Windows 上传入 `-ShowTrace` 会自动打开终端窗口，显示三步预检进度和本批 DevEco Code 会话的实时消息、Skill 和工具调用。显示按样本序号标记，可同时观察并发会话。终端为只读，关闭它后批跑会继续。

Windows 上传入 `-NativeUI` 后，三道预检全部通过才启动 Skill 会话。每条活跃样本使用独立、带鉴权的本地 DevEco Code 服务，自动打开原生终端并附加到批跑正在驱动的同一会话。`-Jobs 2 -NativeUI` 在两个工程并行时打开两个窗口。批跑自动提交任务并推进，关闭终端后会话继续。样本结束时批跑通知对应终端正常退出，Windows Terminal 默认会自动关闭该窗口。命令行日志和同一服务端会话的工具记录保留在结果目录。

无签名模式在批跑前和可能用到设备的会话启动前检查 HDC、模拟器身份、启动状态和 Shell 往返。检查独立于 `-SkipPreflight`。调度器会检查工程各模块，包含设备测试或无法确定依赖的本地任务也会等待设备。纯本地批次和签名模式无需此检查。批跑期间每 12 秒检查一次，共享一次恢复操作，设备测试持锁时不会重启模拟器。持续不可用时暂停派发，原因见批次目录中的 `device.jsonl`、`summary.json`。已开始的任务继续按原时限和完整验收计分。

Windows 可将 `ARKTS_BATCH_EMULATOR_CONFIG` 设为受信任的专用测试实例 JSON 文件的绝对路径，启用自动启动和恢复。未设置时由操作者启动模拟器。示例配置如下。

```json
{
  "executable": "D:/DevEco Studio/tools/emulator/Emulator.exe",
  "name": "Test Phone",
  "devices": "D:/test/devices",
  "images": "D:/test/images",
  "target": "127.0.0.1:5555"
}
```

配置的实例由批跑独占。只有可执行文件、启动参数和实例日志均能核实时，才会关闭内核崩溃的实例或清理已退出虚拟机的残留进程。多设备或身份冲突会停止派发。可选的 `startupAffinity` 是按冷启动尝试顺序使用的 Windows 处理器亲和性掩码数组，仅在启动初期生效，随后恢复原值。一次恢复最多启动三次。人工暂停后不再调度恢复。

`-SkipPreflight` 跳过整批的三道预检。每条样例启动时仍核对固定片段、导入唯一目标，并执行候选异味检测、编译、测试、应用验收和回滚核验。总进度窗口与 `summary.json` 均标明已跳过，适合已确认基线后的补跑。

**仅在可信工程和隔离环境中批跑。** 批跑宿主和原生 general 编辑子任务默认允许全部工具和外部目录访问，可读写本机账户有权访问的其他工程和文件。已有的显式权限限制和 `DEVECO_PERMISSION` 优先。默认值只传给新启动的批跑进程，不写入用户配置。独立评审保持只读，候选提交仍须通过变更范围、业务测试和回滚核验。

批跑使用显式配置了 API 密钥的模型时，每条样本使用独立的 DevEco 数据目录，避免继承其他样本的自动记忆。依靠已有登录状态的配置保留原数据目录。原生会话在编辑子任务完成、尚未提交时若遇到服务端标记为可重试的连接中断，最多在原会话续接一次。续接沿用工作区和原计时起点，保留 `host-before-resume.jsonl` 和完整的服务端事件。重复断连仍算阻塞，只有确认进程退出并核验回滚后才继续。批量免签验收最多等待 45 秒让唯一的模拟器完成启动，发现多设备、实体设备或设备切换时拒绝执行。

批跑中，候选通过正式构建后若冻结的本地测试发生断言失败，框架可先在独立副本中恢复原始源码，以相同工具链、参数和选测范围直接编译运行该套件。仅当原始套件通过且所有失败用例都在新报告中唯一匹配并通过时，才确认本次改动引入了失败。候选仍然失败。证据不足时回退到完整基线构建和测试。设备测试、测试源码编译失败和运行异常仍走完整对照。

每条样例在 DevEco 启动、标注导入与工作区准备完成后开始重构计时。模型编辑、返修、编译、测试、评审、应用与回滚核验均计入 `refactorDurationMs`。长方法和同类或同方法内的代码克隆限时 7 分钟，其余限时 15 分钟。`withinLimit` 要求在限时内通过完整验收并核验回滚。工作区就绪前失败时，重构耗时为 `null`。`-TimeoutSeconds` 单独控制准备阶段和工作区就绪后的会话超时保护。

`preflight.json` 记录已执行的逐条三阶段结果及证据文件。任一阶段失败会停止在该阶段。Skill 阶段的逐条结果在 `summary.json`，可通过 `-OutputDirectory` 选择父目录。独立批跑实例使用同一机器的批测锁。异常中断时，在确认相应 Agent、构建和设备进程退出后执行 `.\run_batch_100.ps1 -Recover`。退出码 0 表示所选操作通过，3 表示范围未通过或有未完成项，2 表示启动或恢复错误。

### 开发机上的四个专项实验脚本

以下四个 Windows PowerShell 入口与快照恢复脚本随仓库分发，适合按异味或数据集序号复测。请先执行 `npm install` 和 `npm run build`。下例在每条结束时恢复原有源码和生产资源、移除该条新增的源码和生产资源。请使用批测专用样例目录，运行期间保持该目录无其他编辑。

```powershell
# 跑 Long Method 本地测试组的第 1 至 3 条；路径替换为本机目录
.\tools\run_long_method_local.ps1 -Workspace "D:\arkts-code-smell\repos" -DatasetRoot "D:\arkts-code-smell\dataset\positive" -StartOrdinal 1 -EndOrdinal 3 -LinterMode required
```

| 脚本（`tools/`） | 数据集（`dataset/positive/`） | 当前展开样本数 |
|---|---|---:|
| `run_long_method_local.ps1` | `local-test/long-method.json` | 8 |
| `run_code_clone_local.ps1` | `local-test/code-clone.json` | 3 |
| `run_long_method_instrument.ps1` | `instrument-test/long-method.json` | 17 |
| `run_code_clone_instrument.ps1` | `instrument-test/code-clone.json` | 27 |

四个入口共用 `run_refactor_experiment.ps1` 和 `task_source_rollback.ps1`；默认从第 1 条跑到数据集末尾，保留 `-StartOrdinal`、`-EndOrdinal`、`-ListOnly` 和 `-LinterMode required|skip`。Linter 默认仍为 `skip`；完整门禁实验显式传 `required`。`-LogDirectory` 可将终端输出同时写入指定目录的 `output<日期时间>.log`。每条结束或异常退出时按预运行快照回滚生产源码，正常结果目录另存 `experiment.json` 记录数据集类型及原序号。

`local`/`instrument` 表示样例来源，不强制覆盖 `auto-test` 的测试类型选择；目标同时有可达的两类测试时仍会全部运行。四个脚本共用源码和设备，必须串行执行。完整命令、单条重跑、日志和路径配置保存在本机 `docs/experiment-scripts.md`。根目录 `docs/` 由 `.gitignore` 忽略，其中的实验记录和报告保留在本机，不随仓库分发。

截至 2026-11-06，三个已有固定样本组均达到“最终 PASS 且在所属时限内”的成功率严格 >70% 目标（Linter skip）：

| 分组 | 时限 | 限时 PASS | 验证运行时 |
|---|---:|---:|---|
| Code Clone 类内 | 420秒 | 13/15（86.7%） | `3b3e937` |
| Long Method 类内 | 420秒 | 19/25（76.0%） | `7fcf2b3` |
| Code Clone 跨类 | 900秒 | 10/14（71.4%） | `2bddaf8` |

完整方法、逐条结果、测试与阶段耗时保存在本机 `docs/code-clone-experiment-20261106.md` 和 `docs/long-method-experiment-20261106.md`。各组对应其冻结验证批次，不表示最终版本一次重跑了全部样例；顶层 Builder 单列，目前没有独立的 Long Method 跨类样本。里程碑 tag 为 `agent-three-groups-passed-20261106`，指向 `ea370d4`，已合并回本地 `dev_cly`。

## 9. 开发与迁移范围

迁移后的 Agent、测试归因、评审及日志优化，以及截至 2026-11-05 的验证边界，保存在本机 `docs/typescript-agent-optimization-retrospective-20261105.md`。

```text
src/
├─ cli.ts / automatic.ts           命令行、配置、粘贴输入和批量调度
├─ skill.ts / client/              Skill 分步命令及与 TUI 共用的桥接、Diff、应用和回滚
├─ models.ts / dataset.ts          任务类型和数据集解析
├─ risk.ts / analysis/             通用风险与六类专项分析（含 literals、long_method、detector_rules）
├─ prompts.ts / linter_profile.ts  提示词和项目规则摘要（含 ruleSet 继承与生成检查）
├─ agent_runtime.ts                Agent 模型/档位解析、工具禁用和环境隔离
├─ review_packet.ts / review_output.ts 集中评审材料与最终 JSON 评审解析
├─ source_format.ts                BOM/换行等常规编码适配
├─ runner.ts / process.ts          并行编排、Loop、失败分析、进程树和超时
├─ gate.ts / smell.ts              外部验证工具入口
├─ workspace.ts                   隔离副本、生产同步与评审材料
├─ test_plan.ts / test_execution.ts 测试发现及本轮真实执行证据
├─ public_contract.ts              公共契约
└─ runtime_smoke.ts                风险触发的公开构造验证
tests/                            Node 原生测试及原 Python 行为固定样本
package.json / package-lock.json   Node 依赖与命令
tsconfig*.json                    TypeScript 编译配置
deveco-plugin/                    Java 插件，通过 Node JSONL 连接 TypeScript 后端
runs/                             历史记录和新运行记录
```

执行回归：

```sh
npm test
```

回归包括原 Python 分析结果对照、受控 Agent/HomeCheck/Hvigor 子进程、测试注册选择、真实报告校验、并行 fail-fast、三轮修复、总超时、生产修改边界和传递依赖。受控测试不等于真实模型、SDK、签名和设备上的全量实验；使用新后端开展实验时应重新验证实际任务。

本次移除了旧 `src/arkts_smell_refactor/`、根 `tests/test_*.py` 和 `pyproject.toml`，清理旧 Python 缓存及临时验证副本；历史 `runs` 保留。插件界面及应用事务仍使用 Java，连接层已切换到 Node：配置 Node 可执行文件和本仓库根目录，先运行 `npm install`、`npm run build`。详见 [插件说明](deveco-plugin/README.md)。本机 `docs/` 中带日期的旧实验报告保留原始命令，属于历史证据。
