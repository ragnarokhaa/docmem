/** TUI 渲染冒烟：用 ink-testing-library 挂载 App，断言主菜单渲染（无需 TTY）。 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Engine } from "../src/engine.js";
import { App } from "../src/tui/app.js";

let tmp: string;
let engine: Engine;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "docmem-tui-"));
  const home = path.join(tmp, ".docmem");
  Engine.init({ home });
  engine = Engine.open({ home });
});

afterEach(() => {
  engine.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("TUI App", () => {
  it("挂载并渲染主菜单", () => {
    const { lastFrame, unmount } = render(<App engine={engine} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("docmem");
    expect(frame).toContain("Dashboard");
    expect(frame).toContain("Recall");
    expect(frame).toContain("Quit");
    unmount();
  });
});
