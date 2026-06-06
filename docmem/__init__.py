"""docmem —— 本地工作文档总结 Agent。

融合 TencentDB Agent Memory 的分层金字塔（L0→L3）与 Hermes 的有界冻结顶层，
做到：文档越读越懂、摘要全链路可溯源、两段式廉价召回。

分层不变量（见《工作文档总结Agent_记忆融合方案.md》§2/§3）：
  L0 原文  -> refs/ + chunks 表
  L1 原子  -> atoms 表（每条带 source_ref）
  L2 摘要  -> scenarios/*.md（每行带 [ref]）
  L3 冻结顶层 -> profile/MEMORY.md + profile/USER.md（有字符上限、版本化）
"""

__version__ = "0.1.0"

__all__ = ["__version__"]
