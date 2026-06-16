/** TUI 基础组件：受控文本输入 + 单选列表。
 *
 * 全部基于 ink 核心（Box / Text / useInput）自研，不引入 ink-text-input /
 * ink-select-input 等小部件包，避免与 ink 主版本的 peer 冲突，保持依赖最小。
 */

import { Box, Text, useInput } from "ink";
import { useState } from "react";

export function TextInput({
  value,
  onChange,
  onSubmit,
  onCancel,
  placeholder = "",
  focus = true,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit?: (v: string) => void;
  onCancel?: () => void;
  placeholder?: string;
  focus?: boolean;
}) {
  useInput(
    (input, key) => {
      if (key.return) {
        onSubmit?.(value);
        return;
      }
      if (key.escape) {
        onCancel?.();
        return;
      }
      if (key.backspace || key.delete) {
        onChange(value.slice(0, -1));
        return;
      }
      // 仅接受可见字符，过滤光标/控制键
      if (input && !key.ctrl && !key.meta && !key.tab && !key.upArrow && !key.downArrow && !key.leftArrow && !key.rightArrow) {
        onChange(value + input);
      }
    },
    { isActive: focus },
  );

  const empty = value.length === 0;
  return (
    <Text>
      <Text color="cyan">{"❯ "}</Text>
      <Text dimColor={empty}>{empty ? placeholder || " " : value}</Text>
      {focus ? <Text color="cyan">{"▌"}</Text> : null}
    </Text>
  );
}

export interface SelectItem<T> {
  label: string;
  value: T;
  hint?: string;
}

export function SelectList<T>({
  items,
  onSelect,
  focus = true,
  limit = 12,
}: {
  items: SelectItem<T>[];
  onSelect: (item: SelectItem<T>) => void;
  focus?: boolean;
  limit?: number;
}) {
  const [index, setIndex] = useState(0);
  useInput(
    (input, key) => {
      if (key.upArrow || input === "k") setIndex((i) => (i - 1 + items.length) % items.length);
      else if (key.downArrow || input === "j") setIndex((i) => (i + 1) % items.length);
      else if (key.return && items[index]) onSelect(items[index]);
    },
    { isActive: focus && items.length > 0 },
  );

  // 简单视窗滚动：把高亮项尽量居中
  const start = Math.max(0, Math.min(index - Math.floor(limit / 2), Math.max(0, items.length - limit)));
  const view = items.slice(start, start + limit);
  return (
    <Box flexDirection="column">
      {view.map((it, i) => {
        const real = start + i;
        const active = real === index;
        const text = (active ? "❯ " : "  ") + it.label + (it.hint ? "   " + it.hint : "");
        return (
          <Text key={real} inverse={active} color={active ? "cyan" : undefined}>
            {text}
          </Text>
        );
      })}
      {items.length > view.length ? <Text dimColor>{`  … 共 ${items.length} 项，↑/↓ 滚动`}</Text> : null}
    </Box>
  );
}
