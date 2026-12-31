import { describe, expect, it } from "vitest";
import { INTERNAL_PREFIX, parseChangelogHistory, WIP_PREFIX } from "./changelog-parse.ts";

const FIXTURE = `# 更新日志

## [Unreleased]

- 修复：还没发版的修复一条
- 内部：只留档的内部条目
- WIP：未开放功能的开发记录

## [1.2.0] - 2026-09-23

- 新增：命运之刃五步链
- 内部：构建管线内部调整
- WIP：未开放项
- 修复：药包打不开

## [1.1.0] - 2026-09-23

* 星号条目也要能解析
- 内部：纯内部的小节

## [1.0.0] - 2026-09-23

- 内部：全是内部条目的小节
`;

describe("parseChangelogHistory", () => {
  it("按文件顺序返回已发版小节，解析日期并默认剔除内部与 WIP 条目", () => {
    expect(parseChangelogHistory(FIXTURE)).toEqual([
      { version: "1.2.0", date: "2026-09-23", notes: ["新增：命运之刃五步链", "修复：药包打不开"] },
      { version: "1.1.0", date: "2026-09-23", notes: ["星号条目也要能解析"] },
    ]);
  });

  it("hiddenPrefixes 为空时保留内部与 WIP 条目（供 release 检查）", () => {
    const v120 = parseChangelogHistory(FIXTURE, { hiddenPrefixes: [] }).find((r) => r.version === "1.2.0");
    expect(v120?.notes).toEqual(["新增：命运之刃五步链", "内部：构建管线内部调整", "WIP：未开放项", "修复：药包打不开"]);
    expect(parseChangelogHistory(FIXTURE, { hiddenPrefixes: [] }).map((r) => r.version)).toContain("1.0.0");
  });

  it("没有日期的小节 date 为空串；空输入返回空数组", () => {
    expect(parseChangelogHistory("## [0.1.0]\n\n- 早期条目\n")).toEqual([{ version: "0.1.0", date: "", notes: ["早期条目"] }]);
    expect(parseChangelogHistory("")).toEqual([]);
  });

  it("Unreleased 小节不进历史，留档前缀常量稳定", () => {
    expect(parseChangelogHistory(FIXTURE).map((r) => r.version)).not.toContain("Unreleased");
    expect(INTERNAL_PREFIX).toBe("内部：");
    expect(WIP_PREFIX).toBe("WIP：");
  });
});
