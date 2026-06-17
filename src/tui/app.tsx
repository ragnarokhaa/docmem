/** docmem TUI（Ink）：前台交互式单进程「服务」。
 *
 * 整个会话复用同一个 Engine 实例（打开一次 SQLite，菜单/视图共享）。
 * 视图：Dashboard / Recall→Drill-down / Ask / Action Items / Ingest。
 * 后续 P2(Obsidian) / P3(飞书) 的后台 worker 会挂在本进程内。
 */

import { Box, render, Text, useApp, useInput } from "ink";
import { useEffect, useState } from "react";

import * as feishu from "../adapters/feishu/index.js";
import * as obsidian from "../adapters/obsidian.js";
import { Engine } from "../engine.js";
import { StoreError } from "../errors.js";
import { reportCounts } from "../ingest.js";
import type { IngestReport } from "../ingest.js";
import type { RecallHit } from "../recall.js";
import { startWorkers } from "../service/runtime.js";
import type { ActionItemRow } from "../store.js";
import { SelectList, TextInput, type SelectItem } from "./components.js";

type View = "menu" | "dashboard" | "recall" | "ask" | "actions" | "ingest" | "obsidian" | "feishu";

// --------------------------------------------------------------------------
// 顶部 / 底部
// --------------------------------------------------------------------------
function Header({ home }: { home: string }) {
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text>
        <Text bold color="cyan">docmem</Text> <Text dimColor>本地工作文档记忆 · TUI</Text>
      </Text>
      <Text dimColor>{home}</Text>
    </Box>
  );
}

function Footer({ view }: { view: View }) {
  return (
    <Box marginTop={1}>
      <Text dimColor>{view === "menu" ? "↑/↓ 选择 · Enter 确认 · 选 Quit 退出" : "Esc 返回"}</Text>
    </Box>
  );
}

// --------------------------------------------------------------------------
// 菜单
// --------------------------------------------------------------------------
function MenuView({ onSelect, onQuit }: { onSelect: (v: View) => void; onQuit: () => void }) {
  const items: SelectItem<string>[] = [
    { label: "Dashboard  概览", value: "dashboard" },
    { label: "Recall     关键词召回", value: "recall" },
    { label: "Ask        问答（需密钥）", value: "ask" },
    { label: "Actions    行动项", value: "actions" },
    { label: "Ingest     导入文档", value: "ingest" },
    { label: "Obsidian   Vault 导入/导出", value: "obsidian" },
    { label: "Feishu     飞书导入/导出", value: "feishu" },
    { label: "Quit       退出", value: "__quit" },
  ];
  return <SelectList items={items} onSelect={(it) => (it.value === "__quit" ? onQuit() : onSelect(it.value as View))} />;
}

// --------------------------------------------------------------------------
// Dashboard
// --------------------------------------------------------------------------
function DashboardView({ engine, onBack }: { engine: Engine; onBack: () => void }) {
  const [stats, setStats] = useState<Record<string, number> | null>(null);
  const [openItems, setOpenItems] = useState(0);
  useEffect(() => {
    setStats(engine.stats());
    setOpenItems(engine.actionItems({ status: "open" }).length);
  }, [engine]);
  useInput((input, key) => {
    if (key.escape || input === "q") onBack();
  });
  if (!stats) return <Text>加载中…</Text>;
  return (
    <Box flexDirection="column">
      <Text>文档 documents：<Text color="green">{stats.documents ?? 0}</Text></Text>
      <Text>切块 chunks：   <Text color="green">{stats.chunks ?? 0}</Text></Text>
      <Text>原子 atoms：    <Text color="green">{stats.atoms ?? 0}</Text></Text>
      <Text>行动项 open：   <Text color="green">{openItems}</Text> / {stats.action_items ?? 0}</Text>
      <Text dimColor>密钥：{engine.hasCredential() ? "已配置" : "未配置（Ask/带 LLM 的导入不可用）"}</Text>
    </Box>
  );
}

// --------------------------------------------------------------------------
// Recall → Drill-down
// --------------------------------------------------------------------------
function RecallView({ engine, onBack }: { engine: Engine; onBack: () => void }) {
  const [query, setQuery] = useState("");
  const [phase, setPhase] = useState<"input" | "results" | "drill">("input");
  const [hits, setHits] = useState<RecallHit[]>([]);
  const [drillText, setDrillText] = useState("");

  const runSearch = (q: string) => {
    if (!q.trim()) return;
    setHits(engine.recall(q).hits);
    setPhase("results");
  };

  useInput(
    (_input, key) => {
      if (phase === "results" && key.escape) setPhase("input");
      else if (phase === "drill" && key.escape) setPhase("results");
    },
    { isActive: phase !== "input" },
  );

  if (phase === "input") {
    return (
      <Box flexDirection="column">
        <Text>输入关键词后回车（Esc 返回菜单）：</Text>
        <TextInput value={query} onChange={setQuery} onSubmit={runSearch} onCancel={onBack} placeholder="如：网关选型" />
      </Box>
    );
  }

  if (phase === "results") {
    if (hits.length === 0) {
      return (
        <Box flexDirection="column">
          <Text dimColor>无命中：{query}</Text>
          <Text dimColor>Esc 重新输入</Text>
        </Box>
      );
    }
    const items: SelectItem<RecallHit>[] = hits.map((h) => ({
      label: `[${h.atom.type}] ${h.atom.content.slice(0, 48)}${h.conflict ? "  ⚠冲突" : ""}`,
      value: h,
      hint: h.atom.atom_id,
    }));
    return (
      <Box flexDirection="column">
        <Text dimColor>命中 {hits.length} 条 · Enter 下钻到 L0 · Esc 重新输入</Text>
        <SelectList
          items={items}
          onSelect={(it) => {
            const ch = engine.drillDown(it.value.atom.source_ref);
            setDrillText(ch?.text ?? "（无法解析到 L0）");
            setPhase("drill");
          }}
        />
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Text dimColor>L0 原文（Esc 返回结果）：</Text>
      <Box borderStyle="round" borderColor="gray" paddingX={1}>
        <Text>{drillText.slice(0, 1200)}</Text>
      </Box>
    </Box>
  );
}

// --------------------------------------------------------------------------
// Ask（异步，需密钥）
// --------------------------------------------------------------------------
function AskView({ engine, onBack }: { engine: Engine; onBack: () => void }) {
  const [query, setQuery] = useState("");
  const [phase, setPhase] = useState<"input" | "loading" | "answer" | "error">("input");
  const [answer, setAnswer] = useState("");
  const [sources, setSources] = useState<RecallHit[]>([]);
  const [err, setErr] = useState("");

  const ask = async (q: string) => {
    if (!q.trim()) return;
    setPhase("loading");
    try {
      const res = await engine.ask(q);
      setAnswer(res.answer);
      setSources(res.recall.hits);
      setPhase("answer");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setPhase("error");
    }
  };

  useInput(
    (input, key) => {
      if ((phase === "answer" || phase === "error") && (key.escape || input === "q")) setPhase("input");
    },
    { isActive: phase === "answer" || phase === "error" },
  );

  if (phase === "loading") return <Text><Text color="yellow">●</Text> 思考中…</Text>;
  if (phase === "answer") {
    return (
      <Box flexDirection="column">
        <Text>{answer}</Text>
        <Text dimColor>{`来源 ${sources.length} 条 · Esc 再问`}</Text>
      </Box>
    );
  }
  if (phase === "error") {
    return (
      <Box flexDirection="column">
        <Text color="red">无法作答：{err}</Text>
        <Text dimColor>多半是未配置密钥（ANTHROPIC_API_KEY）。Esc 返回</Text>
      </Box>
    );
  }
  return (
    <Box flexDirection="column">
      <Text>问一个问题后回车（Esc 返回菜单）：</Text>
      <TextInput value={query} onChange={setQuery} onSubmit={ask} onCancel={onBack} placeholder="如：周会改到周几" />
    </Box>
  );
}

// --------------------------------------------------------------------------
// Action Items
// --------------------------------------------------------------------------
function ActionsView({ engine, onBack }: { engine: Engine; onBack: () => void }) {
  const [rows, setRows] = useState<ActionItemRow[] | null>(null);
  useEffect(() => {
    setRows(engine.actionItems());
  }, [engine]);
  useInput((input, key) => {
    if (key.escape || input === "q") onBack();
  });
  if (!rows) return <Text>加载中…</Text>;
  if (rows.length === 0) {
    return (
      <Box flexDirection="column">
        <Text dimColor>（无行动项）</Text>
        <Text dimColor>Esc 返回</Text>
      </Box>
    );
  }
  return (
    <Box flexDirection="column">
      {rows.slice(0, 15).map((r) => (
        <Text key={r.atom_id}>
          <Text color="yellow">[{r.status}]</Text> {(r.content ?? "").slice(0, 54)}
          {r.owner ? <Text dimColor>{"  @" + r.owner}</Text> : null}
        </Text>
      ))}
      <Text dimColor>共 {rows.length} 条 · Esc 返回</Text>
    </Box>
  );
}

// --------------------------------------------------------------------------
// Ingest（异步）
// --------------------------------------------------------------------------
function IngestView({ engine, onBack }: { engine: Engine; onBack: () => void }) {
  const [path, setPath] = useState("");
  const [phase, setPhase] = useState<"input" | "running" | "done" | "error">("input");
  const [report, setReport] = useState<IngestReport | null>(null);
  const [err, setErr] = useState("");
  const noLlm = !engine.hasCredential();

  const run = async (p: string) => {
    if (!p.trim()) return;
    setPhase("running");
    try {
      setReport(await engine.ingest([p], { noLlm }));
      setPhase("done");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setPhase("error");
    }
  };

  useInput(
    (input, key) => {
      if ((phase === "done" || phase === "error") && (key.escape || input === "q")) setPhase("input");
    },
    { isActive: phase === "done" || phase === "error" },
  );

  if (phase === "running") return <Text><Text color="yellow">●</Text> 导入中…</Text>;
  if (phase === "error") {
    return (
      <Box flexDirection="column">
        <Text color="red">导入失败：{err}</Text>
        <Text dimColor>Esc 返回</Text>
      </Box>
    );
  }
  if (phase === "done" && report) {
    return (
      <Box flexDirection="column">
        {report.docs.length === 0 ? <Text dimColor>无可处理文件（支持 md/txt）</Text> : null}
        {report.docs.map((d) => (
          <Text key={d.docId}>
            {d.status === "error" ? <Text color="red">✗</Text> : <Text color="green">✓</Text>} {d.path.split("/").pop()}{" "}
            <Text dimColor>{d.status} · {d.nChunks} chunk → {d.nAtoms} atom</Text>
          </Text>
        ))}
        <Text dimColor>Esc 继续</Text>
      </Box>
    );
  }
  return (
    <Box flexDirection="column">
      <Text>输入文件或目录路径后回车（Esc 返回菜单）：</Text>
      <TextInput value={path} onChange={setPath} onSubmit={run} onCancel={onBack} placeholder="如：./docs 或 ./report.md" />
      <Text dimColor>{noLlm ? "未配置密钥：将以 --no-llm 只建 L0" : "将抽取 L1 原子（已配置密钥）"}</Text>
    </Box>
  );
}

// --------------------------------------------------------------------------
// Obsidian（导入 / 导出）
// --------------------------------------------------------------------------
function ObsidianView({ engine, onBack }: { engine: Engine; onBack: () => void }) {
  const vault = engine.cfg.obsidian.vaultPath;
  const [phase, setPhase] = useState<"menu" | "running" | "done" | "error">("menu");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  const doImport = async () => {
    setPhase("running");
    try {
      const r = await obsidian.importVault(engine, { noLlm: !engine.hasCredential() });
      const c = reportCounts(r.report);
      setMsg(`导入：扫描 ${r.files.length} 文件 · 入库 ${c.nIngested} · 跳过 ${c.nSkipped} · 失败 ${c.nError}`);
      setPhase("done");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setPhase("error");
    }
  };
  const doExport = async () => {
    setPhase("running");
    try {
      const res = obsidian.exportVault(engine);
      setMsg(`导出：摘要 ${res.summaries.length} · 画布 ${res.canvases.length} · 镜像 chunk ${res.mirroredChunks} → ${res.outDir}`);
      setPhase("done");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setPhase("error");
    }
  };

  useInput(
    (input, key) => {
      if ((phase === "done" || phase === "error") && (key.escape || input === "q")) setPhase("menu");
    },
    { isActive: phase === "done" || phase === "error" },
  );
  useInput(
    (_i, key) => {
      if (phase === "menu" && key.escape) onBack();
    },
    { isActive: phase === "menu" },
  );

  if (!vault) {
    return (
      <Box flexDirection="column">
        <Text color="red">未配置 Obsidian vault_path</Text>
        <Text dimColor>编辑 .docmem/config.yaml 的 obsidian.vault_path 后重试。Esc 返回</Text>
      </Box>
    );
  }
  if (phase === "running") return <Text><Text color="yellow">●</Text> 处理中…</Text>;
  if (phase === "done") {
    return (
      <Box flexDirection="column">
        <Text color="green">{msg}</Text>
        <Text dimColor>Esc 返回</Text>
      </Box>
    );
  }
  if (phase === "error") {
    return (
      <Box flexDirection="column">
        <Text color="red">失败：{err}</Text>
        <Text dimColor>Esc 返回</Text>
      </Box>
    );
  }
  const items: SelectItem<string>[] = [
    { label: "Import  从 Vault 导入为记忆", value: "import" },
    { label: "Export  把 L2 摘要写回 Vault", value: "export" },
  ];
  return (
    <Box flexDirection="column">
      <Text dimColor>Vault：{vault}</Text>
      <SelectList items={items} onSelect={(it) => (it.value === "import" ? doImport() : doExport())} />
      <Text dimColor>Enter 执行 · Esc 返回</Text>
    </Box>
  );
}

// --------------------------------------------------------------------------
// 飞书（导入 / 导出）
// --------------------------------------------------------------------------
function FeishuView({ engine, onBack }: { engine: Engine; onBack: () => void }) {
  const [phase, setPhase] = useState<"menu" | "running" | "done" | "error">("menu");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  const withClient = async (fn: (c: feishu.FeishuClient) => Promise<string>) => {
    setPhase("running");
    try {
      const client = feishu.clientFromEnv(engine.cfg.feishu);
      setMsg(await fn(client));
      setPhase("done");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setPhase("error");
    }
  };
  const doImport = () =>
    withClient(async (c) => {
      const r = await feishu.importFeishu(engine, c, { noLlm: !engine.hasCredential() });
      const cc = reportCounts(r.report);
      return `导入：拉取 ${r.files.length} 篇 · 入库 ${cc.nIngested} · 失败 ${cc.nError}`;
    });
  const doExport = () =>
    withClient(async (c) => {
      const res = await feishu.exportFeishu(engine, c);
      return `导出：${res.exported.length} 篇（新建 ${res.exported.filter((x) => x.created).length}）`;
    });

  useInput(
    (input, key) => {
      if ((phase === "done" || phase === "error") && (key.escape || input === "q")) setPhase("menu");
    },
    { isActive: phase === "done" || phase === "error" },
  );
  useInput(
    (_i, key) => {
      if (phase === "menu" && key.escape) onBack();
    },
    { isActive: phase === "menu" },
  );

  if (phase === "running") return <Text><Text color="yellow">●</Text> 处理中…</Text>;
  if (phase === "done") {
    return (
      <Box flexDirection="column">
        <Text color="green">{msg}</Text>
        <Text dimColor>Esc 返回</Text>
      </Box>
    );
  }
  if (phase === "error") {
    return (
      <Box flexDirection="column">
        <Text color="red">失败：{err}</Text>
        <Text dimColor>多半是未配置 FEISHU_APP_ID / FEISHU_APP_SECRET。Esc 返回</Text>
      </Box>
    );
  }
  const items: SelectItem<string>[] = [
    { label: "Import  从飞书导入为记忆", value: "import" },
    { label: "Export  把 L2 摘要写回飞书", value: "export" },
  ];
  return (
    <Box flexDirection="column">
      <Text dimColor>需 FEISHU_APP_ID / FEISHU_APP_SECRET；文档 ID 配于 feishu.import.document_ids</Text>
      <SelectList items={items} onSelect={(it) => (it.value === "import" ? doImport() : doExport())} />
      <Text dimColor>Enter 执行 · Esc 返回</Text>
    </Box>
  );
}

// --------------------------------------------------------------------------
// App 根组件
// --------------------------------------------------------------------------
export function App({ engine }: { engine: Engine }) {
  const { exit } = useApp();
  const [view, setView] = useState<View>("menu");
  const [workerMsg, setWorkerMsg] = useState("");
  const back = () => setView("menu");

  useEffect(() => {
    const h = startWorkers(engine, (e) => setWorkerMsg(`[${e.source}] ${e.message}`));
    if (h.active.length) setWorkerMsg("后台 worker：" + h.active.join("；"));
    return () => h.stop();
  }, [engine]);

  return (
    <Box flexDirection="column" padding={1}>
      <Header home={engine.paths.home} />
      {view === "menu" && <MenuView onSelect={setView} onQuit={exit} />}
      {view === "dashboard" && <DashboardView engine={engine} onBack={back} />}
      {view === "recall" && <RecallView engine={engine} onBack={back} />}
      {view === "ask" && <AskView engine={engine} onBack={back} />}
      {view === "actions" && <ActionsView engine={engine} onBack={back} />}
      {view === "ingest" && <IngestView engine={engine} onBack={back} />}
      {view === "obsidian" && <ObsidianView engine={engine} onBack={back} />}
      {view === "feishu" && <FeishuView engine={engine} onBack={back} />}
      {workerMsg ? (
        <Box marginTop={1}>
          <Text dimColor>● {workerMsg}</Text>
        </Box>
      ) : null}
      <Footer view={view} />
    </Box>
  );
}

// --------------------------------------------------------------------------
// 入口：CLI `docmem tui` 动态 import 调用本函数
// --------------------------------------------------------------------------
export async function runTui(opts: { home?: string } = {}): Promise<number> {
  let engine: Engine;
  try {
    engine = Engine.open({ home: opts.home });
  } catch (e) {
    if (e instanceof StoreError) {
      console.log("记忆库未初始化，已自动初始化。");
      Engine.init({ home: opts.home });
      engine = Engine.open({ home: opts.home });
    } else {
      throw e;
    }
  }
  const app = render(<App engine={engine} />);
  await app.waitUntilExit();
  engine.close();
  return 0;
}
