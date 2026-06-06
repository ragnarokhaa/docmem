"""docmem 命令行入口。

M0 已实现：``init``、``doctor``。
其余子命令（ingest/summarize/ask/recall/drill-down/digest/profile/action-items/memory）
先占位，分别在 M1–M4 落地。
"""

from __future__ import annotations

import argparse
import sys
from typing import Sequence

from . import __version__
from .config import Config
from .errors import DocmemError
from .paths import MemoryPaths

# M0–M4 全部命令均已落地，无占位命令。


# --------------------------------------------------------------------------- #
# 小工具
# --------------------------------------------------------------------------- #
def _load_dotenv() -> None:
    """本地开发：把 ./.env 读进环境变量（密钥不落盘进配置/代码）。"""
    try:
        from dotenv import load_dotenv
    except ImportError:  # pragma: no cover
        return
    load_dotenv()


def _ok(label: str, detail: str = "") -> str:
    return f"  \033[32m✓\033[0m {label}" + (f"  {detail}" if detail else "")


def _bad(label: str, detail: str = "") -> str:
    return f"  \033[31m✗\033[0m {label}" + (f"  {detail}" if detail else "")


def _dot(label: str, detail: str = "") -> str:
    return f"  • {label}" + (f"  {detail}" if detail else "")


def _section(title: str) -> str:
    return f"\n\033[1m{title}\033[0m"


# --------------------------------------------------------------------------- #
# init
# --------------------------------------------------------------------------- #
def cmd_init(args: argparse.Namespace) -> int:
    from . import store

    paths = MemoryPaths.resolve(args.home)
    report = store.init_memory(paths)

    print(_section("docmem init"))
    print(_dot("记忆库根目录", str(report.home)))
    if report.already_initialized:
        print(_ok("已是初始化状态（幂等，无破坏）"))
    sub_created = [d for d in report.created_dirs if d != report.home]
    if sub_created:
        print(_ok("创建子目录", "、".join(d.name + "/" for d in sub_created)))
    else:
        print(_dot("子目录", "已存在"))
    print(_ok("写入 config.yaml") if report.wrote_config else _dot("config.yaml", "已存在，未覆盖"))
    print(_ok("创建 state.db + schema") if report.created_db else _dot("state.db", "已存在，schema 已对齐"))
    if report.seeded_profile:
        print(_ok("初始化 L3 文件", "、".join(p.name for p in report.seeded_profile)))
    print(_dot(f"schema 版本 v{report.schema_version}"))
    print(f"\n完成。下一步：`docmem doctor` 自检，或编辑 {paths.config_file}")
    return 0


# --------------------------------------------------------------------------- #
# doctor
# --------------------------------------------------------------------------- #
def cmd_doctor(args: argparse.Namespace) -> int:
    from . import embed, llm, store

    paths = MemoryPaths.resolve(args.home)
    cfg = Config.load(paths)
    overall_ok = True

    # ---- 配置 ----
    print(_section("配置"))
    print(_dot("记忆库根目录", str(paths.home)))
    print(_dot("LLM", f"{cfg.llm.provider} · {cfg.llm.model}"))
    print(_dot("LLM base_url", cfg.llm.base_url))
    print(_dot("Embedding", f"{cfg.embedding.provider} · {cfg.embedding.model} · {cfg.embedding.dimensions}d"))

    # ---- 存储 ----
    print(_section("存储（SQLite + sqlite-vec + FTS5）"))
    if not paths.db_file.exists():
        print(_bad("state.db 不存在", "先运行 `docmem init`"))
        overall_ok = False
    else:
        try:
            con = store.open_store(paths)
            try:
                tables = store.list_tables(con)
                missing = store.EXPECTED_TABLES - tables
                if missing:
                    print(_bad("schema 缺表", "、".join(sorted(missing))))
                    overall_ok = False
                else:
                    print(_ok("schema 完整", f"v{store.get_meta(con, 'schema_version')}，{len(store.EXPECTED_TABLES)} 张表/虚拟表"))
                print(_ok("sqlite-vec", store.vec_version(con)))
                print(_ok("FTS5") if store.fts5_available(con) else _bad("FTS5 不可用"))
                st = store.stats(con)
                print(_dot("行数", "  ".join(f"{k}={v}" for k, v in st.items())))
            finally:
                con.close()
        except DocmemError as e:
            print(_bad("打开存储失败", str(e)))
            overall_ok = False

    # ---- Embedding ----
    print(_section("Embedding 自检"))
    if args.no_embed:
        print(_dot("已跳过", "--no-embed"))
    else:
        try:
            embedder = embed.make_embedder(cfg)
            if type(embedder).__name__ == "FastEmbedEmbedder":
                print(_dot("提示", f"首次运行会下载 {cfg.embedding.model} 模型，请耐心等待（已缓存则秒过）"))
            info = embed.probe(embedder)
            line = f"{info.backend} · {info.model_name} · {info.dimensions}d"
            if info.ok:
                print(_ok("本地向量化", line))
                print(_dot("细节", info.detail))
            else:
                print(_bad("本地向量化", line))
                print(_dot("细节", info.detail))
                print(_dot("提示", "首次需联网下载模型；受限网络可临时 DOCMEM_EMBED_BACKEND=hash 离线自检"))
                overall_ok = False
        except DocmemError as e:
            print(_bad("构造编码器失败", str(e)))
            overall_ok = False

    # ---- LLM ----
    print(_section("云端 LLM 自检"))
    if args.no_llm:
        print(_dot("已跳过", "--no-llm"))
    else:
        info = llm.probe(cfg)
        if not info.key_present:
            print(_bad("未找到密钥", info.detail))
            print(_dot("提示", "设置 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN（可放 .env）"))
            overall_ok = False
        else:
            print(_dot("密钥来源", f"{info.key_source}（{info.key_scheme}）"))  # 仅变量名与方案，绝不含密钥值
            if info.reachable:
                served = f"（服务端: {info.model_served}）" if info.model_served else ""
                print(_ok("连通", f"{info.model}{served}"))
                print(_dot("响应", info.detail))
            else:
                print(_bad("无法连通", info.detail))
                overall_ok = False

    # ---- L3 冻结顶层用量 ----
    if paths.db_file.exists():
        from . import profile

        u = profile.usage(paths, cfg)
        print(_section("L3 冻结顶层用量"))
        for t, fname in (("memory", "MEMORY.md"), ("user", "USER.md")):
            info = u[t]
            line = f"{info['chars']}/{info['limit']} 字（{info['pct']:.0f}%）"
            if info["chars"] > info["limit"]:
                print(_bad(fname, line + " 超预算！"))
                overall_ok = False
            else:
                print(_dot(fname, line))

    # ---- 结论 ----
    print(_section("结论"))
    if overall_ok:
        print(_ok("全部检查通过"))
    else:
        print(_bad("存在未通过项（见上）"))
    return 0 if overall_ok else 1


# --------------------------------------------------------------------------- #
# ingest（M1）
# --------------------------------------------------------------------------- #
def _build_llm(cfg: Config):
    """构造云端 LLM 客户端（缺密钥即抛 ConfigError）。独立函数便于测试替换。"""
    from .llm import LLMClient

    return LLMClient(cfg)


def cmd_ingest(args: argparse.Namespace) -> int:
    from . import embed, store
    from . import ingest as ingestmod

    paths = MemoryPaths.resolve(args.home)
    if not paths.db_file.exists():
        print(_bad("记忆库未初始化", "先运行 `docmem init`"))
        return 1
    cfg = Config.load(paths)
    embedder = embed.make_embedder(cfg)

    llm = None
    if args.no_llm:
        print(_dot("提示", "--no-llm：仅解析+切分+索引 L0，跳过 L1 原子抽取"))
    else:
        try:
            llm = _build_llm(cfg)
        except DocmemError as e:
            print(_bad("云端 LLM 不可用", str(e)))
            print(_dot("提示", "设置密钥后重试，或加 --no-llm 仅建 L0（不抽原子）"))
            return 1

    warnings: list[str] = []
    con = store.open_store(paths)
    try:
        report = ingestmod.ingest_paths(
            con, paths, cfg, embedder, llm, args.paths, logger=warnings.append
        )
        _print_ingest_report(report)
        _print_drill_demo(con)
    finally:
        con.close()

    if warnings:
        print(_section("LLM 抽取告警"))
        for line in warnings[:5]:
            print(_dot("", line))
    return 1 if report.n_error else 0


def _print_ingest_report(report) -> None:
    print(_section("Ingest 结果"))
    if not report.docs:
        print(_dot("无可处理文件", "支持 md/txt/pdf/docx/pptx"))
        return
    for d in report.docs:
        if d.status == "skipped":
            print(_dot(d.path.name, f"未变更，跳过（已有 {d.n_atoms} 原子）"))
        elif d.status == "error":
            print(_bad(d.path.name, d.error))
        else:
            tag = "重导" if d.status == "reingested" else "导入"
            print(_ok(d.path.name, f"{tag}：{d.n_chunks} chunk → {d.n_atoms} atom"))
            extra = []
            if d.by_type:
                extra.append(" ".join(f"{k}={v}" for k, v in sorted(d.by_type.items())))
            if d.deduped:
                extra.append(f"去重 {d.deduped}")
            if d.conflicts:
                extra.append(f"冲突 {d.conflicts}")
            if d.dropped:
                extra.append(f"安全丢弃 {d.dropped}")
            if extra:
                print(_dot("", " | ".join(extra)))
    print(_section("汇总"))
    print(_dot("文档", f"{len(report.docs)}（导入 {report.n_ingested} / "
               f"跳过 {report.n_skipped} / 失败 {report.n_error}）"))
    print(_dot("chunk / atom", f"{report.total_chunks} / {report.total_atoms}"))


def _print_drill_demo(con) -> None:
    """演示 L1→L0 下钻不变量：取一条原子，按 source_ref 取回来源 chunk 原文。"""
    from . import store

    row = con.execute(
        "SELECT atom_id, type, content, source_ref FROM atoms "
        "ORDER BY salience DESC, rowid LIMIT 1"
    ).fetchone()
    print(_section("下钻验证（L1 → L0 不变量）"))
    if row is None:
        print(_dot("无原子可演示", "（如用了 --no-llm 或本批未抽到原子）"))
        return
    ch = store.drill_down(con, row["source_ref"])
    print(_dot("atom", f"[{row['type']}] {row['content'][:60]}"))
    print(_dot("source_ref", row["source_ref"]))
    if ch is not None:
        text = ch["text"] or ""
        excerpt = " ".join(text.split())[:90]
        print(_ok("取回来源 chunk 原文", f"{ch['chunk_id']} · {ch['ref_path']}"))
        print(_dot("原文片段", excerpt + ("…" if len(text) > 90 else "")))
    else:
        print(_bad("下钻失败", "source_ref 无法解析到 chunk"))


# --------------------------------------------------------------------------- #
# summarize（M2）
# --------------------------------------------------------------------------- #
def cmd_summarize(args: argparse.Namespace) -> int:
    from . import store
    from . import summarize as summ

    paths = MemoryPaths.resolve(args.home)
    if not paths.db_file.exists():
        print(_bad("记忆库未初始化", "先运行 `docmem init`"))
        return 1
    cfg = Config.load(paths)

    llm = None
    if not args.no_llm:
        try:
            llm = _build_llm(cfg)
        except DocmemError as e:
            print(_bad("云端 LLM 不可用", str(e)))
            print(_dot("提示", "加 --no-llm 用确定性回退（按类型分组，仍带 ref）"))
            return 1

    con = store.open_store(paths)
    try:
        try:
            res = summ.summarize_document(con, paths, cfg, llm, args.doc, style=args.style)
        except DocmemError as e:
            print(_bad("摘要失败", str(e)))
            return 1

        n_lines, with_ref, unresolved = summ.validate(con, res.scenario_path.read_text("utf-8"))
        print(_section("Summarize 结果"))
        print(_ok("文档", f"{res.title}  ({res.doc_id})"))
        if res.used_fallback:
            print(_dot("模式", "确定性回退（未用 LLM 或解析失败）"))
        print(_ok("L2 摘要", str(res.scenario_path)))
        print(_ok("Mermaid 画布", str(res.canvas_path)))

        print(_section("ref 校验（L2 → L0 不变量）"))
        if n_lines and with_ref == n_lines and not unresolved:
            print(_ok("每条都带可解析 ref", f"{with_ref}/{n_lines} 条，{res.n_refs} 个 ref 均可下钻"))
        else:
            print(_bad("ref 校验未通过",
                       f"带 ref {with_ref}/{n_lines}，无法解析 {len(unresolved)} 个"))
            return 1
        _print_summary_drill_demo(con, res.scenario_path)
        return 0
    finally:
        con.close()


def _print_summary_drill_demo(con, scen_path) -> None:
    from . import store
    from . import summarize as summ

    for line, refs in summ.iter_ref_lines(scen_path.read_text("utf-8")):
        if not refs:
            continue
        ch = store.drill_down(con, refs[0])
        print(_section("下钻演示（摘要条目 → L0 原文）"))
        print(_dot("摘要条目", line.strip()[:72]))
        print(_dot("ref", refs[0]))
        if ch is not None:
            text = ch["text"] or ""
            print(_ok("取回来源 chunk", ch["chunk_id"]))
            print(_dot("原文片段", " ".join(text.split())[:80] + ("…" if len(text) > 80 else "")))
        else:
            print(_bad("下钻失败", refs[0]))
        return


# --------------------------------------------------------------------------- #
# drill-down（M2）
# --------------------------------------------------------------------------- #
def cmd_drill(args: argparse.Namespace) -> int:
    from . import store

    paths = MemoryPaths.resolve(args.home)
    if not paths.db_file.exists():
        print(_bad("记忆库未初始化", "先运行 `docmem init`"))
        return 1
    con = store.open_store(paths)
    try:
        row = store.drill_down(con, args.ref)
        if row is None:
            print(_bad("未找到", f"ref={args.ref} 无法解析到 chunk"))
            return 1
        print(_section("下钻结果"))
        print(_dot("chunk_id", row["chunk_id"]))
        print(_dot("doc_id", row["doc_id"]))
        print(_dot("ref_path", row["ref_path"]))
        print(_section("L0 原文"))
        print(row["text"])
        return 0
    finally:
        con.close()


# --------------------------------------------------------------------------- #
# recall / ask（M3）
# --------------------------------------------------------------------------- #
def _load_l3(paths) -> str:
    """读取 L3 冻结顶层（MEMORY.md + USER.md）作为会话级背景注入。"""
    parts = []
    for p in (paths.memory_md, paths.user_md):
        try:
            t = p.read_text("utf-8").strip()
        except OSError:
            t = ""
        if t:
            parts.append(f"## {p.name}\n{t}")
    return "\n\n".join(parts)


def cmd_recall(args: argparse.Namespace) -> int:
    from . import embed, store
    from . import recall as rec

    paths = MemoryPaths.resolve(args.home)
    if not paths.db_file.exists():
        print(_bad("记忆库未初始化", "先运行 `docmem init`"))
        return 1
    cfg = Config.load(paths)
    embedder = embed.make_embedder(cfg)
    con = store.open_store(paths)
    try:
        result = rec.recall(con, embedder, cfg, args.query, strategy=args.strategy, k=args.k)
        print(_section(f"召回（策略：{result.strategy_used}）"))
        if not result.hits:
            print(_dot("无命中", "换个关键词，或确认已 ingest"))
            return 0
        for h in result.hits:
            flag = " \033[31m⚠冲突\033[0m" if h.conflict else ""
            print(_ok(f"[{h.atom['type']}] {h.atom['content'][:48]}",
                      f"{h.atom['atom_id']} · {h.source} · {h.score:.3f}{flag}"))
        if result.conflicts:
            print(_section("跨文档矛盾标注"))
            for a, b, note in result.conflicts:
                print(_bad("矛盾", f"{a} ↔ {b}（{note}）"))
        return 0
    finally:
        con.close()


def cmd_ask(args: argparse.Namespace) -> int:
    from . import embed, store
    from . import recall as rec

    paths = MemoryPaths.resolve(args.home)
    if not paths.db_file.exists():
        print(_bad("记忆库未初始化", "先运行 `docmem init`"))
        return 1
    cfg = Config.load(paths)
    try:
        llm = _build_llm(cfg)
    except DocmemError as e:
        print(_bad("云端 LLM 不可用", str(e)))
        return 1
    embedder = embed.make_embedder(cfg)
    l3 = _load_l3(paths)
    con = store.open_store(paths)
    try:
        res = rec.answer(con, embedder, cfg, llm, args.query, l3_text=l3, k=args.k)
        print(_section("回答"))
        print(res.answer)
        print(_section(f"来源（召回策略：{res.recall.strategy_used}）"))
        if not res.recall.hits:
            print(_dot("（无召回片段）"))
        for h in res.recall.hits:
            print(_dot(h.atom["atom_id"], h.atom["content"][:48] + (" ⚠冲突" if h.conflict else "")))
        if res.recall.conflicts:
            print(_section("⚠ 跨文档矛盾"))
            for a, b, note in res.recall.conflicts:
                print(_bad("矛盾", f"{a} ↔ {b}（{note}）"))
        return 0
    finally:
        con.close()


# --------------------------------------------------------------------------- #
# profile / memory / digest / action-items（M4）
# --------------------------------------------------------------------------- #
def cmd_profile(args: argparse.Namespace) -> int:
    from . import profile, store

    paths = MemoryPaths.resolve(args.home)
    if not paths.db_file.exists():
        print(_bad("记忆库未初始化", "先运行 `docmem init`"))
        return 1
    cfg = Config.load(paths)
    llm = None
    if not args.no_llm:
        try:
            llm = _build_llm(cfg)
        except DocmemError as e:
            print(_bad("云端 LLM 不可用", str(e)))
            print(_dot("提示", "加 --no-llm 用确定性回退蒸馏"))
            return 1
    con = store.open_store(paths)
    try:
        try:
            wm, wu = profile.distill(con, paths, cfg, llm)
        except DocmemError as e:
            print(_bad("蒸馏失败", str(e)))
            return 1
        print(_section("L3 蒸馏（profile_update）"))
        for w in (wm, wu):
            name = "MEMORY.md" if w.target == "memory" else "USER.md"
            tag = "（截断保预算）" if w.truncated else ""
            ver = f" · 版本 v{w.version}" if w.version else " · 无变化"
            print(_ok(name, f"{w.chars}/{w.limit} 字（{w.pct:.0f}%）{tag}{ver}"))
        print(_dot("说明", "会话开始注入 MEMORY.md+USER.md（中途不改）；超限自动合并、写 profile_versions 可回滚"))
        return 0
    finally:
        con.close()


def cmd_memory(args: argparse.Namespace) -> int:
    from . import profile, store

    paths = MemoryPaths.resolve(args.home)
    if not paths.db_file.exists():
        print(_bad("记忆库未初始化", "先运行 `docmem init`"))
        return 1
    cfg = Config.load(paths)
    con = store.open_store(paths)
    try:
        try:
            w = profile.memory_op(con, paths, cfg, args.action, args.target,
                                  text=args.text, match=args.match)
        except DocmemError as e:
            print(_bad("memory 操作失败", str(e)))
            return 1
        name = "MEMORY.md" if w.target == "memory" else "USER.md"
        print(_section("L3 手改"))
        ver = f" · 版本 v{w.version}" if w.version else ""
        print(_ok(f"{args.action} → {name}", f"{w.chars}/{w.limit} 字（{w.pct:.0f}%）{ver}"))
        return 0
    finally:
        con.close()


def cmd_digest(args: argparse.Namespace) -> int:
    from . import store
    from . import digest as dig

    paths = MemoryPaths.resolve(args.home)
    if not paths.db_file.exists():
        print(_bad("记忆库未初始化", "先运行 `docmem init`"))
        return 1
    cfg = Config.load(paths)
    llm = None
    if not args.no_llm:
        try:
            llm = _build_llm(cfg)
        except DocmemError:
            print(_dot("提示", "LLM 不可用，改用确定性聚合回退"))
    con = store.open_store(paths)
    try:
        try:
            res = dig.digest(con, paths, cfg, llm, scope=args.range, since_days=args.days)
        except DocmemError as e:
            print(_bad("周报生成失败", str(e)))
            return 1
        print(_section("Digest（周报/主题摘要）"))
        print(_ok("已生成", str(res.path)))
        print(_dot("覆盖", f"{res.n_docs} 篇文档 · {res.n_atoms} 条原子 · 范围 {res.scope}"))
        print(_section("内容预览"))
        print(res.content[:1000])
        return 0
    finally:
        con.close()


def cmd_action_items(args: argparse.Namespace) -> int:
    from . import store

    paths = MemoryPaths.resolve(args.home)
    if not paths.db_file.exists():
        print(_bad("记忆库未初始化", "先运行 `docmem init`"))
        return 1
    con = store.open_store(paths)
    try:
        rows = store.list_action_items(con, status=args.status, owner=args.owner)
        print(_section("行动项（跨文档）"))
        if not rows:
            print(_dot("（无）", "ingest 出 action_item 类原子后这里汇总"))
            return 0
        for r in rows:
            meta = " · ".join(x for x in (
                f"owner {r['owner']}" if r["owner"] else "",
                f"due {r['due']}" if r["due"] else "",
                r["status"] or "") if x)
            print(_ok(r["content"][:54], f"{meta}  [{r['source_ref']}]"))
        return 0
    finally:
        con.close()


# --------------------------------------------------------------------------- #
# 解析器
# --------------------------------------------------------------------------- #
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="docmem",
        description="本地工作文档总结 Agent：分层记忆 + 全链路可溯源 + 两段式召回",
    )
    parser.add_argument("--version", action="version", version=f"docmem {__version__}")

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--home",
        default=None,
        metavar="PATH",
        help="记忆库根目录（默认 ./.docmem/，亦可用 DOCMEM_HOME 环境变量）",
    )

    sub = parser.add_subparsers(dest="_command", metavar="<command>")

    p_init = sub.add_parser("init", parents=[common], help="初始化记忆库（建库建目录，幂等）")
    p_init.set_defaults(_func=cmd_init)

    p_doc = sub.add_parser("doctor", parents=[common], help="自检：连通 LLM 与本地 embedding，打印模型信息")
    p_doc.add_argument("--no-llm", action="store_true", help="跳过云端 LLM 探测（不联网）")
    p_doc.add_argument("--no-embed", action="store_true", help="跳过本地 embedding 探测（不加载模型）")
    p_doc.set_defaults(_func=cmd_doctor)

    p_ing = sub.add_parser(
        "ingest", parents=[common],
        help="[M1] 解析→切分→卸载 refs/→抽 L1 原子→去重/冲突/安全扫描→FTS5+向量索引",
    )
    p_ing.add_argument(
        "paths", nargs="+", metavar="PATH",
        help="文档文件或文件夹（md/txt/pdf/docx/pptx，文件夹递归）",
    )
    p_ing.add_argument(
        "--no-llm", action="store_true",
        help="只建 L0（解析+切分+索引），跳过 LLM 原子抽取",
    )
    p_ing.set_defaults(_func=cmd_ingest)

    p_sum = sub.add_parser(
        "summarize", parents=[common],
        help="[M2] 产出 L2 结构化摘要 + Mermaid 画布，写 scenarios/，每条带 [ref]",
    )
    p_sum.add_argument("doc", metavar="DOC", help="doc_id 或源文件路径（亦支持 path/title 模糊匹配）")
    p_sum.add_argument("--style", default=None, help="额外风格要求（如『更简洁』『用英文』）")
    p_sum.add_argument("--no-llm", action="store_true", help="跳过 LLM，用确定性分组回退（仍带 ref）")
    p_sum.set_defaults(_func=cmd_summarize)

    p_drill = sub.add_parser(
        "drill-down", parents=[common],
        help="[M2] 按 ref/atom_id/chunk_id 下钻取回 L0 原文",
    )
    p_drill.add_argument("ref", metavar="REF", help="atom_id / chunk_id / source_ref")
    p_drill.set_defaults(_func=cmd_drill)

    p_rec = sub.add_parser(
        "recall", parents=[common],
        help="[M3] 两段式召回：FTS5 关键词 → 弱了升级 BM25+向量+RRF",
    )
    p_rec.add_argument("query", metavar="QUERY", help="查询词/问题")
    p_rec.add_argument("--strategy", choices=["auto", "keyword", "hybrid"], default=None,
                       help="默认取 config.recall.strategy")
    p_rec.add_argument("-k", "--top-k", type=int, default=None, dest="k",
                       help="返回条数（默认 config.recall.max_results）")
    p_rec.set_defaults(_func=cmd_recall)

    p_ask = sub.add_parser(
        "ask", parents=[common],
        help="[M3] 基于召回 + L3 冻结顶层回答问题，附来源 ref 与矛盾告警",
    )
    p_ask.add_argument("query", metavar="QUERY", help="自然语言问题")
    p_ask.add_argument("-k", "--top-k", type=int, default=None, dest="k", help="召回条数")
    p_ask.set_defaults(_func=cmd_ask)

    p_prof = sub.add_parser(
        "profile", parents=[common],
        help="[M4] 从近期原子蒸馏 L3 画像（MEMORY/USER），容量治理 + 版本化",
    )
    p_prof.add_argument("--no-llm", action="store_true", help="用确定性回退蒸馏（不调 LLM）")
    p_prof.set_defaults(_func=cmd_profile)

    p_mem = sub.add_parser(
        "memory", parents=[common],
        help="[M4] 手改 L3：add/replace/remove（target=memory|user）",
    )
    p_mem.add_argument("action", choices=["add", "replace", "remove"])
    p_mem.add_argument("target", choices=["memory", "user"])
    p_mem.add_argument("--text", default=None, help="add/replace 的条目内容")
    p_mem.add_argument("--match", default=None, help="replace/remove 定位用的唯一子串")
    p_mem.set_defaults(_func=cmd_memory)

    p_dig = sub.add_parser("digest", parents=[common], help="[M4] 周报/主题摘要，跨文档汇总")
    p_dig.add_argument("--range", default="week", help="范围：week（近 N 天）| all（全部）")
    p_dig.add_argument("--days", type=int, default=7, help="week 的天数窗口（默认 7）")
    p_dig.add_argument("--no-llm", action="store_true", help="确定性聚合回退（不调 LLM）")
    p_dig.set_defaults(_func=cmd_digest)

    p_ai = sub.add_parser("action-items", parents=[common], help="[M4] 跨文档行动项清单与状态")
    p_ai.add_argument("--status", default=None, help="按状态过滤（如 open）")
    p_ai.add_argument("--owner", default=None, help="按负责人过滤（子串）")
    p_ai.set_defaults(_func=cmd_action_items)

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    _load_dotenv()
    parser = build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, "_command", None):
        parser.print_help()
        return 0
    try:
        return args._func(args)
    except DocmemError as e:
        print(f"\033[31m错误：\033[0m{e}", file=sys.stderr)
        return 1


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
