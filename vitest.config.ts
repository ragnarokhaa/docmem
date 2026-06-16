import { defineConfig } from "vitest/config";

// 让 esbuild 以 React 自动运行时转译 .tsx（与 tsconfig 的 jsx: react-jsx 对齐），
// 这样 TUI 组件在测试里无需手动 import React。
export default defineConfig({
  esbuild: { jsx: "automatic", jsxImportSource: "react" },
});
