"""jsonutil 测试：鲁棒取出 JSON 数组 / 对象（围栏、前后噪声、截断兜底）。"""

from __future__ import annotations

from docmem import jsonutil


def test_array_plain():
    assert jsonutil.parse_json_array('[{"a":1},{"a":2}]') == [{"a": 1}, {"a": 2}]


def test_array_fenced():
    assert jsonutil.parse_json_array('```json\n[{"a":1}]\n```') == [{"a": 1}]


def test_array_leading_prose_and_trailing_garbage():
    assert jsonutil.parse_json_array('好的：\n[{"a":1}]\n（完）') == [{"a": 1}]


def test_array_truncated_recovered():
    assert jsonutil.parse_json_array('[{"a":1}') == [{"a": 1}]


def test_array_bad_returns_empty():
    assert jsonutil.parse_json_array("根本没有数组") == []


def test_object_plain():
    assert jsonutil.parse_json_object('{"k":[1,2]}') == {"k": [1, 2]}


def test_object_fenced_and_trailing():
    assert jsonutil.parse_json_object('```json\n{"k":1}\n```\n谢谢') == {"k": 1}


def test_object_truncated_recovered():
    assert jsonutil.parse_json_object('{"k":"v"') == {"k": "v"}


def test_object_on_array_returns_empty():
    assert jsonutil.parse_json_object("[1,2,3]") == {}
