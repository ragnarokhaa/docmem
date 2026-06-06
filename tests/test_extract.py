"""extract 测试：JSON 解析鲁棒性、source_ref 赋值、类型/owner 规整。

假 LLM 返回完整 JSON 文本（含数组括号），贴近真实镜像模型行为——它常把数组包在
```json 围栏里并自带 ``[``，故抽取不依赖 assistant 预填，全靠解析器宽进。
"""

from __future__ import annotations

from docmem import extract


class FakeLLM:
    def __init__(self, payload: str):
        self.payload = payload
        self.calls = 0

    def complete(self, prompt, *, system=None, max_tokens=None, temperature=None, prefill=None):
        self.calls += 1
        return self.payload


def test_parses_atoms_and_assigns_source_ref():
    payload = '[{"type":"decision","content":"用 SQLite","salience":0.8},{"type":"fact","content":"支持中文"}]'
    atoms = extract.extract_atoms("doc1", [("doc1#c0000", "片段文本")], FakeLLM(payload))
    assert len(atoms) == 2
    assert atoms[0].type == "decision"
    assert atoms[0].source_ref == "doc1#c0000"
    assert atoms[0].chunk_id == "doc1#c0000"
    assert 0.0 <= atoms[0].salience <= 1.0


def test_parses_fenced_json_block():
    """回归：镜像模型把数组包在 ```json 围栏里（实测行为），必须照样解析。"""
    payload = '```json\n[\n  {"type":"decision","content":"采用 sqlite-vec","salience":0.9}\n]\n```'
    atoms = extract.extract_atoms("d", [("d#c0000", "t")], FakeLLM(payload))
    assert len(atoms) == 1
    assert atoms[0].content == "采用 sqlite-vec"


def test_robust_to_leading_prose_and_trailing_garbage():
    payload = '好的，以下是抽取结果：\n[{"type":"fact","content":"x"}]\n（完）'
    atoms = extract.extract_atoms("d", [("d#c0000", "t")], FakeLLM(payload))
    assert len(atoms) == 1
    assert atoms[0].content == "x"


def test_truncated_json_recovered_by_bracket_fallback():
    # 被 max_tokens 截断、缺尾 ] —— 解析器应补 ] 兜底取回首个对象
    payload = '[{"type":"fact","content":"完整的一条"}'
    atoms = extract.extract_atoms("d", [("d#c0000", "t")], FakeLLM(payload))
    assert len(atoms) == 1
    assert atoms[0].content == "完整的一条"


def test_action_item_keeps_owner_due_others_drop_them():
    payload = ('[{"type":"action_item","content":"做 X","owner":"李四","due":"周一"},'
               '{"type":"fact","content":"y","owner":"应被丢弃"}]')
    atoms = extract.extract_atoms("d", [("d#c0000", "t")], FakeLLM(payload))
    ai = next(a for a in atoms if a.type == "action_item")
    fact = next(a for a in atoms if a.type == "fact")
    assert ai.owner == "李四" and ai.due == "周一"
    assert fact.owner is None and fact.due is None


def test_unknown_type_coerced_to_fact():
    atoms = extract.extract_atoms("d", [("d#c0000", "t")], FakeLLM('[{"type":"banana","content":"z"}]'))
    assert atoms and atoms[0].type == "fact"


def test_alias_type_normalized():
    atoms = extract.extract_atoms("d", [("d#c0000", "t")], FakeLLM('[{"type":"todo","content":"z"}]'))
    assert atoms[0].type == "action_item"


def test_bad_json_returns_empty_not_raise():
    atoms = extract.extract_atoms("d", [("d#c0000", "t")], FakeLLM("这根本不是 JSON 也没有数组"))
    assert atoms == []


def test_call_failure_is_non_fatal():
    class Boom:
        def complete(self, *a, **k):
            raise RuntimeError("network down")

    logs = []
    atoms = extract.extract_atoms("d", [("d#c0", "t"), ("d#c1", "t2")], Boom(), logger=logs.append)
    assert atoms == []
    assert len(logs) == 2
