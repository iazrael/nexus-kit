import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { holdReleaseLock, TOKEN_ENV } from "../release/release.ts";
import {
  extractWritePaths,
  guardCommit,
  guardSession,
  guardWrite,
  MAIN_EDIT_FILE,
  normalizePathForGuard,
  worktreeMainEdit,
} from "./worktree-guard.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...argv: string[]): string {
  return execFileSync("git", argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function createRepo(config: Record<string, unknown> = {}, commitInitial = true): { main: string; commonDir: string } {
  const base = mkdtempSync(join(tmpdir(), "nexus-guard-"));
  dirs.push(base);
  const main = join(base, "repo");
  mkdirSync(main, { recursive: true });
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.email", "t@e.st");
  git(main, "config", "user.name", "t");
  writeFileSync(join(main, "nexus.config.json"), JSON.stringify(config));
  writeFileSync(join(main, "a.txt"), "hello\n");
  if (commitInitial) {
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "init");
  }
  const commonDir = realpathSync(git(main, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  return { main: realpathSync(main), commonDir };
}

describe("normalizePathForGuard", () => {
  it("对尚未创建的新文件也能规范化父目录软链", () => {
    const base = mkdtempSync(join(tmpdir(), "nexus-norm-"));
    dirs.push(base);
    const nonExistent = join(base, "nested/new-file.ts");
    expect(normalizePathForGuard(nonExistent)).toBe(join(realpathSync(base), "nested/new-file.ts"));
  });
});

describe("guardCommit & worktreeMainEdit", () => {
  it("新仓库无 HEAD 时放行首次提交", () => {
    const { main } = createRepo({}, false);
    expect(guardCommit(main, {})).toEqual({ allow: true });
  });

  it("主工作树默认拦截直提；子工作树放行；protectMain=false 放行", () => {
    const { main } = createRepo();
    const blocked = guardCommit(main, {});
    expect(blocked.allow).toBe(false);
    expect(blocked.reason).toContain("禁止");

    const wt = join(main, ".worktrees/feat-a");
    git(main, "worktree", "add", "-q", wt, "-b", "feat/a");
    expect(guardCommit(wt, {})).toEqual({ allow: true });

    const { main: offMain } = createRepo({ worktree: { protectMain: false } });
    expect(guardCommit(offMain, {})).toEqual({ allow: true });
  });

  it("MERGE_HEAD、ALLOW_MAIN_COMMIT=1、main-edit on、有效发版锁令牌均放行，过期或伪造令牌仍拦截", () => {
    const { main, commonDir } = createRepo();
    expect(guardCommit(main, { ALLOW_MAIN_COMMIT: "1" })).toEqual({ allow: true });

    // MERGE_HEAD
    writeFileSync(join(commonDir, "MERGE_HEAD"), "deadbeef\n");
    expect(guardCommit(main, {})).toEqual({ allow: true });
    rmSync(join(commonDir, "MERGE_HEAD"));

    // main-edit on / status / off
    expect(worktreeMainEdit(main, "status")).toContain("开启中");
    expect(worktreeMainEdit(main, "on")).toContain(MAIN_EDIT_FILE);
    expect(worktreeMainEdit(main, "status")).toContain("已开启");
    const viaToggle = guardCommit(main, {});
    expect(viaToggle.allow).toBe(true);
    expect(viaToggle.notice).toContain("main-edit off");
    expect(worktreeMainEdit(main, "off")).toContain("已关闭");
    expect(worktreeMainEdit(main, "off")).toContain("本就是关闭");

    // release lock token
    const now = new Date("2026-12-31T10:00:00Z");
    const lock = holdReleaseLock(commonDir, { ref: "refs/heads/main", ttlMin: 10, now, token: "tok123", pid: 1 });
    expect(guardCommit(main, { [TOKEN_ENV]: lock.token }, now)).toEqual({ allow: true });
    expect(guardCommit(main, { [TOKEN_ENV]: "wrong" }, now).allow).toBe(false);
    expect(guardCommit(main, { [TOKEN_ENV]: lock.token }, new Date("2026-12-31T12:00:00Z")).allow).toBe(false);
  });
});

describe("extractWritePaths & guardWrite", () => {
  it("Antigravity 协议：拦主仓编辑与 apply_edits，放行 .worktrees、产物目录、仓外路径与 main-edit", () => {
    const { main } = createRepo();
    const wt = join(main, ".worktrees/feat-ui");
    git(main, "worktree", "add", "-q", wt, "-b", "feat/ui");
    const artifactDir = mkdtempSync(join(tmpdir(), "nexus-art-"));
    dirs.push(artifactDir);

    // 拦截主仓单文件与尚未创建的新文件
    const deny = guardWrite(
      main,
      {
        cwd: main,
        artifactDirectoryPath: artifactDir,
        toolCall: { name: "write_file", args: { Path: join(main, "src/new.ts") } },
      },
      {},
    );
    expect(deny.decision).toBe("deny");
    expect(String(deny.reason)).toContain("src/new.ts");

    // 拦截 apply_edits
    const denyBatch = guardWrite(
      main,
      {
        cwd: main,
        toolCall: { name: "mcp_agy-fast_fast_apply_edits", args: { cwd: main, edits: [{ path: "a.txt" }] } },
      },
      {},
    );
    expect(denyBatch.decision).toBe("deny");

    // 放行工作树内文件
    expect(guardWrite(main, { cwd: main, toolCall: { name: "edit_file", args: { Path: join(wt, "a.txt") } } }, {})).toEqual({});

    // 放行产物目录与仓外目录
    expect(
      guardWrite(
        main,
        {
          cwd: main,
          artifactDirectoryPath: artifactDir,
          toolCall: { name: "write_file", args: { Path: join(artifactDir, "plan.md") } },
        },
        {},
      ),
    ).toEqual({});

    // 开启 main-edit 后放行
    worktreeMainEdit(main, "on");
    expect(guardWrite(main, { cwd: main, toolCall: { name: "edit_file", args: { Path: join(main, "a.txt") } } }, {})).toEqual({});
  });

  it("Claude Code 协议：返回 hookSpecificOutput.permissionDecision=deny，工作树放行", () => {
    const { main } = createRepo();
    const wt = join(main, ".worktrees/feat-cc");
    git(main, "worktree", "add", "-q", wt, "-b", "feat/cc");

    const deny = guardWrite(main, { cwd: main, tool_name: "Edit", tool_input: { file_path: join(main, "a.txt") } }, {});
    expect(deny).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
      },
    });
    expect(guardWrite(main, { cwd: main, tool_name: "Write", tool_input: { file_path: join(wt, "new.ts") } }, {})).toEqual({});
    expect(extractWritePaths("bad", main)).toEqual({ dialect: "unknown", paths: [], artifactDir: null, cwd: main });
  });
});

describe("guardSession", () => {
  it("主工作树注入 systemMessage，子工作树或关闭保护时返回空对象", () => {
    const { main } = createRepo();
    const wt = join(main, ".worktrees/feat-s");
    git(main, "worktree", "add", "-q", wt, "-b", "feat/s");

    const injected = guardSession(main, { cwd: main }, {});
    expect(injected).toHaveProperty("injectSteps");
    expect(guardSession(wt, { cwd: wt }, {})).toEqual({});

    worktreeMainEdit(main, "on");
    expect(guardSession(main, { cwd: main }, {})).toEqual({});
  });
});
