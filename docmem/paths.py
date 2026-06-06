"""记忆库目录布局（方案 §2.3）。

默认根目录为当前工作目录下的 ``./.docmem/``，可用环境变量 ``DOCMEM_HOME``
或显式参数覆盖（测试始终用临时目录）。

    <home>/
    ├── config.yaml      # 配置（§7）
    ├── state.db         # SQLite：L0 chunks + L1 atoms + sessions + FTS5 + sqlite-vec
    ├── refs/            # L0 原文卸载，100% 可恢复
    │   └── <doc_id>/    #   source.<ext> + chunk-*.md
    ├── scenarios/       # L2 可读摘要（交付物）
    ├── canvas/          # 短期符号记忆：处理过程的 Mermaid 画布
    ├── profile/         # L3 冻结顶层（有字符上限、版本化）
    │   ├── MEMORY.md
    │   └── USER.md
    └── logs/
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

#: 仓库内默认记忆库目录名
DEFAULT_HOME_DIRNAME = ".docmem"
#: 覆盖记忆库根目录的环境变量
ENV_HOME = "DOCMEM_HOME"


def resolve_home(explicit: str | os.PathLike[str] | None = None) -> Path:
    """决定记忆库根目录：显式参数 > ``DOCMEM_HOME`` > ``./.docmem/``。"""
    if explicit:
        return Path(explicit).expanduser().resolve()
    env = os.environ.get(ENV_HOME)
    if env:
        return Path(env).expanduser().resolve()
    return (Path.cwd() / DEFAULT_HOME_DIRNAME).resolve()


@dataclass(frozen=True)
class MemoryPaths:
    """记忆库内所有路径的单一事实来源。"""

    home: Path

    @classmethod
    def resolve(cls, explicit: str | os.PathLike[str] | None = None) -> "MemoryPaths":
        return cls(home=resolve_home(explicit))

    # ---- 顶层文件 ----
    @property
    def config_file(self) -> Path:
        return self.home / "config.yaml"

    @property
    def db_file(self) -> Path:
        return self.home / "state.db"

    # ---- 子目录 ----
    @property
    def refs_dir(self) -> Path:
        return self.home / "refs"

    @property
    def scenarios_dir(self) -> Path:
        return self.home / "scenarios"

    @property
    def canvas_dir(self) -> Path:
        return self.home / "canvas"

    @property
    def profile_dir(self) -> Path:
        return self.home / "profile"

    @property
    def logs_dir(self) -> Path:
        return self.home / "logs"

    # ---- L3 冻结顶层文件 ----
    @property
    def memory_md(self) -> Path:
        return self.profile_dir / "MEMORY.md"

    @property
    def user_md(self) -> Path:
        return self.profile_dir / "USER.md"

    # ---- 派生路径 ----
    def refs_doc_dir(self, doc_id: str) -> Path:
        """某篇文档的 L0 原文卸载目录 ``refs/<doc_id>/``。"""
        return self.refs_dir / doc_id

    def scenario_file(self, doc_id: str) -> Path:
        """某篇文档的 L2 摘要 ``scenarios/<doc_id>.md``。"""
        return self.scenarios_dir / f"{doc_id}.md"

    def canvas_file(self, run_id: str) -> Path:
        """某次处理的 Mermaid 画布 ``canvas/<run_id>.mmd``。"""
        return self.canvas_dir / f"{run_id}.mmd"

    # ---- 维护 ----
    def all_dirs(self) -> list[Path]:
        """init 时需要创建的全部目录。"""
        return [
            self.home,
            self.refs_dir,
            self.scenarios_dir,
            self.canvas_dir,
            self.profile_dir,
            self.logs_dir,
        ]

    def ensure_dirs(self) -> None:
        """幂等地创建全部目录。"""
        for d in self.all_dirs():
            d.mkdir(parents=True, exist_ok=True)

    def is_initialized(self) -> bool:
        """记忆库是否已 init（config + db 均在）。"""
        return self.config_file.exists() and self.db_file.exists()


__all__ = ["MemoryPaths", "resolve_home", "DEFAULT_HOME_DIRNAME", "ENV_HOME"]
