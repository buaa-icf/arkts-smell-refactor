---
name: arkts-smell-refactor
description: 在 DevEco 对话中检测 ArkTS 异味，调度子 Agent 在副本中重构和返修，由共享后端验收并生成候选，按用户选择应用、复检或回滚。用于 HarmonyOS 工程的完整异味重构流程。
---

# ArkTS 异味检测与重构

你负责对话和外层重构、返修任务的衔接。Skill 自带运行时，检测、风险分析、工作区准备、验收、独立语义评审和文件事务由运行时执行。支持 Feature Envy、Long Method、Switch Statement、Code Clone。

普通交互首次执行前阅读 [CLI 约定](references/cli.md)。使用安装目录中的 scripts/run.mjs，不寻找开发仓库，不要求用户填写 backend。默认从当前工作目录向上找到最近的 Harmony 工程，也可用 --project 指定。沿用用户明确选择的工程；全局安装不绑定某个业务项目。一次流程中的工程、工具配置保持一致，不能因切换聊天目录而改变目标。批测宿主提供已通过的预检和固定工作流脚本时，加载本 Skill 后直接执行下方批测流程。

## 启动预检：缺项即结束

任何检测、导入、准备或模型任务之前，先对目标工程执行 doctor。Node 无法启动、预检命令报错、result.stop 为 true 或 result.verdict 为 BLOCKED 时，列出 missing 中具体缺项、reason 和 action，说明“本次执行到此结束”，然后结束本轮回复。**不继续扫描，不打开副本，不调用重构或返修模型，不尝试改业务代码、配置或权限来绕过缺项。** 用户补齐环境并再次发起请求后，重新预检。

预检通过也不能宣称全部外部环境已验证。工具存在、SDK 可读、模型可见或凭据已配置，不等于网络、凭据有效性、签名或设备测试实际成功；按 doctor 的检查范围说明。当前宿主缺少可用的原生 task 或可编辑子 Agent 时，同样报告能力缺失并结束，不能自行换成后台 execute 掩盖差异。

用户明确要求查看已有历史、Diff、恢复查看、回滚或完成已有任务清理时，可直接使用对应恢复/finish 命令，不因当前 SDK 或模型故障阻止找回已有结果或收尾。这不是继续一个已被预检阻断的新重构流程。

## 对话流程

1. **检测并展示全部结果。** 对用户指定的文件或目录运行 scan，已有报告则运行 import。保存原 responseFile，按 result.issues 原顺序从 1 编号，展示每项的异味、文件/行号、方法、概述和支持状态。包括仅能查看的项；同文件、同类型的多处命中分行列出。
2. **让用户选择，再准备该项。** 除非用户明确要求到检测为止，或已经明确指定唯一一处要重构的异味，否则在展示结果后，立即用当前宿主的原生 question 工具调用 result.questionInput，等待用户点击。只有文件路径或“重构这个文件里的异味”不能在多个问题中确定一项。questionInput 为 null 时展示结果后结束。若工具不可用，沿用相同编号，请用户回复一个可重构项的序号或“仅查看结果”。用户关闭、取消或选择仅查看结果时在此结束。收到未能唯一定位的自由输入时先澄清。选择前不 prepare、不开工作区、不派发 Agent。

   用 `prepare --from <原responseFile> --choice <所选完整标签或序号>` 准备一项；用户已明确指定的唯一目标可直接用 `--issue <issueId>`。用返回的 taskHandle 说明风险、建议和必须保留的行为，按需通过 --instructions-file 传入业务约束。点击表示同意为该项生成候选，应用仍按第 7 步授权。约束改变后重新准备，证据过期则重新检测并使用新列表。
3. **打开编辑副本。** 用户选择生成候选或已经要求重构该问题时，调用 open-workspace --task。保存返回的 workspaceId、editDirectory 和 promptFile。这些是实际编辑入口；原工程、冻结候选的 content/after 和验证目录都不是编辑入口。
4. **外层启动重构 Agent。** 阅读 [外层 Agent 指南](references/outer-agent.md)，通过当前 DevEco 已提供的原生 task 调用可编辑的 general 子 Agent。传入本次 promptFile、editDirectory 的绝对路径和修改边界，等待子任务真正结束。不要虚构 task 的 cwd 或权限参数；遵守宿主对具体副本路径的权限要求。子 Agent 的“完成”只表示编辑结束。
5. **验收并按证据返修。** 调用 validate-workspace --workspace。后端检查修改、执行门禁，并在条件满足时启动独立只读 reviewer。只有本轮 FAIL 且 repairEligible 为 true，并提供 repairPromptFile 时，才在同一副本启动新的返修子任务，读取该提示后定向修复，再验收同一 workspaceId。首次重构后最多三次返修，以后端轮次和资格为准；不得重开工作区重置次数。BLOCKED、stop 为 true、不可归因或无返修资格时，不再编辑，执行下一步收尾后报告并结束。
6. **结束编辑并清理。** 所有本任务的原生子任务都已结束或已停止，且不再继续返修时，调用 finish --task <taskHandle>。PASS 展示候选前、BLOCKED/不可返修 FAIL/取消结束回复前都要收尾；已准备但未启动 Agent 的任务也可收尾。子 Agent 返回后若还要验收或返修，不能提前 finish。读取 removed、retained 和 warnings；有清理警告时说明保留路径，不能把警告改写成原验收失败，也不能宣称缓存全部清空。
7. **展示候选并应用。** 展示本轮判定、门禁状态、关键 Diff、变更文件和证据路径。finish 保留候选及恢复材料，不影响候选审阅和应用。只有通过验收的候选才可应用。先展示具体变更；用户已授权应用该候选或已明确授权相应范围的自动应用时，调用 apply --candidate <id> --confirm <同一id>，随后 validate-applied。没有应用授权时提供查看完整 Diff、应用或停止的选择。不要手工复制候选文件绕过事务。
8. **反馈或回滚。** 分别报告候选结论、应用事务状态和原工程复检结果。应用后验证阻塞时报告并结束，不能自动返修原工程。用户选择恢复时，使用对应候选的 rollback --confirm；报告 ROLLED_BACK 或具体冲突，保留用户后续修改。

在 `deveco run` 端到端测评中，按提示词使用宿主提供的 `case-workflow.mjs start`。提供固定片段证据时，脚本核对数据集标注的源码片段和克隆两端，导入唯一目标，并用指定的 `--test-kind` 准备工作区。提示词已授权临时应用该条 PASS 候选时，直接走第 7 步，无需再调用 question。按照 `validate-applied` 返回的 `validationMode` 报告实际验证方式；`REUSED_CANDIDATE` 表示实际写入内容已核对，采用该候选已有的验收结论。测评脚本负责回滚时，会话交回事务状态及候选标识，由脚本核验和恢复。

批测宿主明确提供固定的 `case-workflow.mjs` 入口时，使用它的 `start` 和 `submit` 代办 CLI 步骤。按紧凑回执派发原生 general 子任务，始终传入本轮的编辑目录和提示文件的完整绝对路径，等待子任务结束后提交。`submit` 在终态自动收尾，批测预授权仅适用于本会话通过全部验收的候选。普通交互继续按上述流程展示检测结果、确认选择和取得应用授权。

## 状态和证据

- ok 为 true 表示命令执行完毕，不等于门禁通过。读取本轮 verdict；缺证据、工具异常、空报告不能当作通过。Linter 跳过时明确标为跳过。
- 外层子 Agent 的编辑与自查不能替代后端独立评审。Skill 默认流程不用 execute；它只保留给兼容入口。
- 保留工程路径、检测 responseFile、issueId、taskHandle、workspaceId 和当前 candidateId。validate-candidate 会生成新 ID，后续审阅与应用使用新候选。
- 恢复工作区执行时先预检，再读取保存的结果。只有未 finish 的工作区可用原 workspaceId 续验；已结束任务从候选 restore/validate-candidate 继续，不能再编辑已回收的工作区。候选历史仅对 hasCandidate 为 true 的记录调用 restore。原工程或配置改变仍需重新检测并 prepare。标识和材料不完整时说明缺项，不猜测或自行造对象。
- 后端在每轮验收结束后回收构建临时副本；finish 再回收任务的重复 staging/edit 副本。保留一份完整基线、候选前后内容、选测与评审证据、日志和应用/回滚事务，不承诺零磁盘占用。宿主强制退出或对话中断时不保证 finish 已执行；确认所有子任务停止后，可用同一 taskHandle 幂等补做 finish。
- Windows PowerShell 读取 JSON 回执时用 Get-Content -Raw -Encoding UTF8，再 ConvertFrom-Json。优先读取 responseFile 中需要的字段，不把完整源码哈希清单或整段大 JSON 灌入对话。
- 同一工程逐项执行。原工程或配置漂移时按后端拒绝结果重新准备，不覆盖当前源码。副本与基线检查是后端边界，不能宣称原生子 Agent 具有操作系统沙箱。

最后说明原工程是否实际修改、本轮验证结论、当前候选/事务状态及证据位置。发现环境缺项时，最后一条回复列出缺项和补齐方法，不附带继续自动执行的承诺。
