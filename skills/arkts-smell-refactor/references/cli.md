# CLI 调用与结果约定

使用已安装 Skill 的入口，不依赖开发仓库：

    node "<Skill目录>/scripts/run.mjs" <command> [--project "<工程绝对路径>"] [--config "<工具配置.json>"] [选项]

全局 Skill 根据每次调用的 cwd 向上寻找最近的 Harmony 工程。目录不明确或用户指定其他工程时，用 --project 选择；不要沿用其他项目的历史绑定。第一次确认工程后，后续显式传同一 --project。相对的扫描和输入路径按调用时 cwd 解析，建议使用绝对路径。

--config 可选，仅提供 SDK 和工具策略。运行时决定自身后端位置，无需用户填写 backend、bridgePath 或 runs。同一流程保持工具策略一致，策略或源码改变会使旧证据失效。

## 预检

每次新检测/重构流程先运行 doctor。阻塞时 stdout 返回以下结构，退出码为 3：

    {
      "schemaVersion": 1,
      "ok": false,
      "command": "doctor",
      "result": {
        "verdict": "BLOCKED",
        "stop": true,
        "missing": [
          { "name": "缺失能力", "reason": "实际检查原因", "action": "补齐或配置方法" }
        ]
      }
    }

预检成功时 result.verdict 为 PASS、stop 为 false、missing 为空。doctor 不生成 responseFile。遇阻塞或预检命令失败，向用户呈现缺项并结束，不运行后续检测或模型任务。scan、prepare、open-workspace、validate-workspace 等命令也会预检；不能省略首次向用户解释依赖检查的步骤。

检查范围以返回证据为准。Node、打包依赖、HomeCheck、SDK、工具路径、模型可见性、凭据存在性，与真实网络调用、凭据有效性、签名和设备运行分别说明。未执行的能力不能报告为已验证。history、diff、restore、rollback、apply、finish 不要求 SDK/模型预检，便于环境故障时查看、恢复或清理已有任务；apply 自身仍要求有效 PASS 候选、基线一致和应用授权。

设备测试出现签名相关 BLOCKED 时，读取该轮 backend/signing-report-test.json 的 reasonCode、action、candidates 与 deviceCheck。已有签名但 HDC 未找到、设备未连接或 UDID 无法读取，都不能描述成“用户没有签名”，也不能直接要求重新签名。设备授权匹配只表示前置检查通过，实际安装与测试仍以门禁结果为准；报告中不要展示设备标识、签名密码或原始 Profile。

import 的命令实现也支持离线读取报告，无须 SDK 或模型。但在 Skill 发起的新检测/重构对话中，仍必须先 doctor，再 import；不能在预检失败后用离线导入继续该流程。

后端独立评审默认使用 zhipu-coding/glm-5，沿用现有模型策略。使用其他已配置模型时，在启动 DevEco 的环境中设置 ARKTS_REVIEW_MODEL=provider/model；可选 ARKTS_REVIEW_VARIANT。doctor 同时检查模型可见性和认证配置存在性，不显示凭据。自定义 provider 可通过用户级 DevEco 配置的 provider.options.apiKey（支持环境变量引用）配置；只有 models 列表而没有认证不能通过预检。

## 工作流命令

| 命令及选项 | 用途与衔接 |
| --- | --- |
| doctor | 检查环境，返回缺项及停止要求。 |
| scan --scope "<文件或目录>" | 执行现场检测，保存 responseFile 与原范围。跨文件克隆可加 `--files-from "<文件列表.json>"`，传入范围内生产源码路径的 JSON 数组。相对路径从业务工程根目录解析。 |
| import --file "<报告.json>" | 规范化并保存已有报告，不等于重新检测。 |
| prepare --from "<responseFile>" --issue "<issueId>" | 选择问题，冻结基线、分析风险，返回 taskHandle。测评清单指定验收类型时传 `--test-kind local-test` 或 `--test-kind instrument-test`。 |
| prepare --from "<responseFile>" --choice "<所选标签或序号>" | 用户点击或回复编号后，从此回执中选择一项。与 --issue 二选一。 |
| prepare … --instructions-file "<UTF-8文本>" | 准备时加入用户业务约束。 |
| open-workspace --task "<taskHandle>" | 创建外层可编辑副本，返回 workspaceId、editDirectory、promptFile。 |
| validate-workspace --workspace "<workspaceId>" | 接收副本修改、验收并独立评审；返回候选及返修资格。 |
| finish --task "<taskHandle>" | 所有子任务停止且不再返修后结束任务，回收副本并保留候选、基线、日志和回滚材料；可重复执行补做清理。 |
| diff --candidate "<candidateId>" [--file "<候选内相对路径>"] | 读取冻结候选全部或单文件 Diff。 |
| validate-candidate --candidate "<candidateId>" | 对冻结候选重新验收，返回新候选 ID；不是外层编辑接收入口。 |
| apply --candidate "<candidateId>" --confirm "<同一ID>" | 检查基线并事务化应用 PASS 候选，须有用户授权。 |
| validate-applied --candidate "<candidateId>" | 核对 APPLIED 事务、工程快照、配置和候选验收证据。完全一致时返回 `REUSED_CANDIDATE`，跳过重复门禁与范围扫描。需要重新执行门禁并刷新问题时加 `--mode full`。 |
| history | 列出当前工程运行记录及应用状态。 |
| restore --candidate "<candidateId>" | 查看具有候选的历史记录和事务，不写回生产源码。 |
| rollback --candidate "<candidateId>" --confirm "<同一ID>" | 按事务恢复应用前内容，保留后续修改并报告冲突。 |

execute --task 保留兼容原后端自动编排，不属于此 Skill 默认流程。原生子 Agent 缺失或权限阻塞时，不自动回退 execute。

scan 和 import 的 result.questionInput 是供宿主原生 question 工具直接使用的参数对象（questions、单选 options）；它不是终端命令。呈现选项时保留每个 label 的原文及编号，description 显示位置。若界面需要分页，保留原编号，提供翻页或返回完整编号列表的入口，所有可重构项都应可达。永远以同一次 responseFile 解析点击的标签，例如 `--choice "#3 过长方法"`，文本回退可用 `--choice 3`。回执之间的编号不通用。仅查看结果或取消时不调用 prepare。旧回执缺少 questionInput 时展示原 issues 编号，用同一回执继续。

## 外层编辑与返修

open-workspace 返回后，当前 DevEco 对话调用原生 task，详见 [外层 Agent 指南](outer-agent.md)。子任务真正结束后才运行 validate-workspace。验收数据包含 candidate、result、workspaceId、attempt、repairEligible、repairPromptFile；具体字段是否存在以本轮结果为准。

- result.verdict 为 PASS：读取 candidate.candidateId，finish 收尾后展示 Diff，按授权应用。
- result.verdict 为 FAIL，repairEligible 为 true 且有 repairPromptFile：在同一 editDirectory 启动定向返修，随后验收同一 workspaceId。
- BLOCKED、stop 为 true、无返修资格或次数耗尽：确认子任务停止后 finish，报告并结束，不再启动编辑 Agent。

后端记录轮次并限制首次重构后的三次返修。聊天也应记录实际启动次数；换聊天、子任务或提示文件不能重置计数。同一工作区不可并发编辑或验收。

## 任务收尾与保留材料

finish 是外层对话的收尾步骤，在本任务所有原生子 Agent 已完成或已停止、且不再返修后调用。仅子 Agent 返回时不能直接清理，因为接下来仍需验收。用户取消或决定停止返修时也先等待/停止子任务，再 finish；不能与原生 task、构建或验收并发执行。

若命令返回 cleanup.deferred 为 true，表示异常或超时后尚不能确认子进程退出，不要立即收尾；先确认所有编辑、构建和测试进程已停止。遗留 RUNNING 状态或操作锁会阻止 finish，需报告阻塞并保留材料，不能伪造完成状态或擅自删锁。

每轮验收结束后后端自动回收可重建的构建副本。finish 结束对应任务并回收重复工程副本，保留一份完整基线、prepared/backend 选测与风险材料、候选前后内容、验收与评审日志、事务记录，以及需要保护的未封存修改。返回 result.state 为 FINISHED；result.removed 是已清理目录，result.retained 是保留目录，result.warnings 是清理失败或需保留的说明。向用户报告警告和保留路径，不覆盖原 PASS/FAIL/BLOCKED 结论。

OHPM 等工具在缓存内部创建的 junction/symlink 作为链接本身清除，不进入其目标目录；日志归档只读取缓存中的真实文件。缓存根、祖先目录以及草稿/日志归档路径仍不允许链接。对外部链接目标不进行读取、递归删除或日志复制。

已 finish 的 workspace 不可再编辑或续验。需要重新验收已有候选时使用 restore、validate-candidate；应用、应用后复检和回滚仍使用保留的候选材料。配置或原工程变化时仍按基线检查拒绝结果重新检测、prepare，不能用旧 ID 绕过。

宿主强制退出、断电或对话中断时，外层可能没有执行 finish。确认所有相关子任务和验收进程停止后，使用原 taskHandle 再运行 finish；重复执行可重试尚未清理的缓存。不要手工删除整个 runs、基线或候选目录来代替收尾。

## 输出与恢复

stdout 为 JSON，stderr 提供阶段事件。业务操作的公共外层包含 ok、command、projectRoot、result 和保存完整结果的 responseFile；doctor 与启动预检阻塞结果不生成结果文件。门禁可能位于外层 result 内的流水线 result，不能只看 ok。

| 内容 | 从最外层 JSON 读取 |
| --- | --- |
| 目标工程 | projectRoot |
| 预检结论 | result.verdict、result.stop、result.missing |
| 问题及身份 | result.issues 各项的 issueId |
| 检测证据文件 | responseFile |
| 准备结果 | result.taskHandle、result.risk |
| 编辑入口 | result.workspaceId、result.editDirectory、result.promptFile |
| 验收与返修 | result.result.verdict、result.repairEligible、result.repairPromptFile、result.attempt |
| 验收候选 | result.candidate.candidateId |
| 任务收尾 | result.taskHandle、result.state、result.removed、result.retained、result.warnings |
| 应用/恢复状态 | result.transaction.state，冲突见 result.transaction.conflicts |
| 历史/恢复查看 | result.records；restore 的 result.candidate 和可选 result.transaction |

退出码 0 表示命令完成，仍需解读结果；2 表示参数、桥接或执行错误；3 表示未通过、环境阻塞或回滚冲突。非零退出也要读取完整结果。Node 或启动器无法运行时，报告错误并结束，不能先尝试其他工作流命令。

Windows PowerShell 读取 JSON 文件必须显式用 UTF-8，例如：

    $receipt = Get-Content -LiteralPath "<responseFile>" -Raw -Encoding UTF8 | ConvertFrom-Json
    $receipt.result.result.verdict
    $receipt.result.candidate.candidateId

优先读取已保存的 responseFile 并选择所需字段，避免解析混合了进度事件的终端输出，也不要直接打印完整的 baselineFiles/afterFiles 等大清单。候选是否存在以实际字段为准，不能由 JSON 读取错误推断“没有候选”。

跨聊天继续编辑/验收前重新预检，再读取原 responseFile。taskHandle、workspaceId、candidateId 不能互换。不要手工造 Issue、哈希或验收结果。中断记录不表示任务完成；未确认子任务结束时，不可启动并发返修或验收。
