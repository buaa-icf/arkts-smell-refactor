export const CLONE_DETECTOR_RULES = [
  "已核对的 HomeCheck 默认规则使用源码 token 滑动窗口：minimumTokens=100，标识符和字面量均归一化，忽略日志，保留类型和装饰器。",
  "默认 similarityThreshold=1.0；小于 1.0 才启用 Type-3 近似匹配。这里的词法形态相似度不是检测器的判定值。",
  "检测窗口可以跨方法边界；保留的 import、字段、构造器、单例 getter 和委托方法也可能组成重复骨架。",
  "改名、替换常量、改空白或只移动原样代码不能消除归一化克隆；需共享有意义的实现并显式保留实例差异。",
  "数字是已核对版本的默认参数，不是消息中 tokens/lines 的推导值，也不保证自定义配置相同；最终以本轮 HomeCheck 为准。",
  "先核对已知实例及相邻重复骨架；不要为查阈值搜索工作区或网络，也不要为凑小于 100 tokens 删除公共入口或制造无意义差异。"
];
export const DEFAULT_LONG_METHOD_UI_SOFT_LINES = 80;

export const LONG_METHOD_DETECTOR_RULES = [
  "计数基于方法源码：去掉注释后，忽略空行和仅含 { 或 } 的行；不是语句数或文件总行数。",
  `已核对的 HomeCheck 默认阈值：普通方法 50 行；UI 方法软阈值 ${DEFAULT_LONG_METHOD_UI_SOFT_LINES} 行、硬阈值 120 行；严格超过阈值才报告。`,
  "UI 判定包括组件 build、@Builder、关联 ViewTree 的方法及组件 UI 生命周期；不能仅凭方法名字推断。",
  `UI 超过 ${DEFAULT_LONG_METHOD_UI_SOFT_LINES} 行即使只报 warning，仍属于残留异味；降到 120 行以内不等于通过。`,
  "消息中的 Current/Max 是原检测证据；默认值不是所有版本或自定义配置的保证，最终以本轮 HomeCheck 为准。",
  "平台检查原目标及本轮修改/新增生产代码；原入口和新 helper 都必须避免残留长方法，不能把完整长方法搬给 helper。",
  "按完整职责拆分后核对计数并留适度余量；不得压缩多条语句到一行、删除必要注释或机械按行切片规避检测。"
];
