import { createHash as cryptoHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  commitAll,
  configure,
  delivered,
  deliveredWithDeletion,
  detachedScenario,
  editTask,
  executorConfig,
  finished,
  git,
  ready,
  repo,
  review,
  run,
  success,
  taskPath,
} from "./task-test-helpers.mjs";

test("旧任务未声明 deletable 也可以删除并验收", () => {
  const root = repo(),
    wt = deliveredWithDeletion(root, (s) => s.writable.push("guide.jpg"));
  const verified = success(run(root, "verify", "cancel-buy"));
  assert.ok(verified.changed.includes("guide.jpg"));
  success(run(root, "accept", "cancel-buy", "--review", review(root, git(wt, "rev-parse", "HEAD"))));
});

test("旧任务重命名不需要额外删除授权", () => {
  const root = repo();
  deliveredWithDeletion(
    root,
    (s) => s.writable.push("guide.jpg", "guide-renamed.jpg"),
    (wt) => git(wt, "mv", "guide.jpg", "guide-renamed.jpg"),
  );
  const verified = success(run(root, "verify", "cancel-buy"));
  assert.ok(verified.changed.includes("guide.jpg"));
  assert.ok(verified.changed.includes("guide-renamed.jpg"));
});

test("未声明 deletable 的任务配置字段与顺序不变，定义指纹不受新字段影响", async () => {
  const { parseSpec, config } = await import("../packages/devflow/dist/task/definition.js");
  const root = repo();
  success(run(root, "new", "cancel-buy", "--title", "指纹"));
  let raw;
  editTask(root, (s) => {
    raw = structuredClone(s);
  });
  const legacyKeys = [
    "version",
    "id",
    "branch",
    "worktree",
    "goal",
    "scope",
    "writable",
    "inputs",
    "dependencies",
    "verify",
    "productReviewRequired",
  ];
  assert.deepEqual(Object.keys(parseSpec(raw, root, config(root), "cancel-buy")), legacyKeys);
  const declared = parseSpec({ ...raw, deletable: ["guide.jpg"] }, root, config(root), "cancel-buy");
  assert.deepEqual(Object.keys(declared), [...legacyKeys.slice(0, 7), "deletable", ...legacyKeys.slice(7)]);
});

test("旧的 writable 和 deletable 仅作元数据，不校验授权路径", () => {
  const root = repo();
  deliveredWithDeletion(root, (s) => {
    s.writable = ["old/**"];
    s.deletable = ["../obsolete", "tasks/cancel-buy.md"];
  });
  assert.equal(success(run(root, "verify", "cancel-buy")).passed, true);
});

test("路径软链、坏配置、缺 goal 和未知命令有明确失败", () => {
  const root = repo();
  ready(root);
  editTask(root, (s) => {
    s.goal = "";
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "incomplete");
  assert.match(run(root, "dispatch", "cancel-buy", "--dry-run").stderr, /goal/);
  editTask(root, (s) => {
    s.goal = "cancel";
    s.inputs = [{ path: ".git/config", sha256: "0".repeat(64) }];
  });
  assert.match(run(root, "dispatch", "cancel-buy", "--dry-run").stderr, /禁止(写入|访问)/);
  assert.notEqual(run(root, "unknown", "cancel-buy").status, 0);
  const help = run(root, "--help");
  assert.equal(help.status, 0);
  const missing = run(root);
  assert.equal(missing.status, 2);
  configure(root, (cfg) => {
    cfg.executors.agy.mode = "typo";
  });
  assert.match(run(root, "status").stderr, /mode/);
});

test("任务执行配置可覆盖默认预算与模型，输入只读副本不污染主仓", () => {
  const root = repo();
  ready(root);
  writeFileSync(join(root, "input.txt"), "fixture-input");
  editTask(root, (s) => {
    s.execution = {
      model: "task-model",
      budgetMinutes: 1,
      progressMinutes: 0.5,
      hardTimeoutMinutes: 0,
    };
    s.inputs = [
      {
        path: "input.txt",
        sha256: "988d844190c9507fd0dc2489834de24120bc2971f8d473c0f372bdcc31d0f33b1",
      },
    ];
  });
  // Pin the known fixture bytes; the digest is the external input fingerprint.
  editTask(root, (s) => {
    s.inputs[0].sha256 = cryptoHash("sha256").update("fixture-input").digest("hex");
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "input");
  const preview = success(run(root, "dispatch", "cancel-buy", "--dry-run"));
  assert.match(preview.prompt, /预算 1 分钟/);
  const started = success(run(root, "start", "cancel-buy", "--owner", "executor"));
  assert.equal(readFileSync(join(started.worktree, "input.txt"), "utf8"), "fixture-input");
  assert.equal(git(root, "status", "--porcelain"), "");
  editTask(root, (s) => {
    s.execution.extra = 1;
  });
  assert.match(run(root, "dispatch", "cancel-buy", "--dry-run").stderr, /未知 execution/);
});

test("已验收前置可派发，前置后来有修改时拒绝使用", () => {
  const root = repo(),
    wt = delivered(root);
  success(run(root, "verify", "cancel-buy"));
  success(run(root, "accept", "cancel-buy", "--review", review(root, git(wt, "rev-parse", "HEAD"))));
  ready(root, "follow-up");
  editTask(
    root,
    (s) => {
      s.dependencies = [{ id: "cancel-buy" }];
    },
    "follow-up",
  );
  git(root, "add", ".");
  git(root, "commit", "-m", "valid dependency");
  assert.equal(run(root, "dispatch", "follow-up", "--dry-run").status, 0);
  writeFileSync(join(wt, "artifact.txt"), "later");
  git(wt, "add", ".");
  git(wt, "commit", "-m", "changed dependency");
  assert.match(run(root, "dispatch", "follow-up", "--dry-run").stderr, /前置任务版本变化/);
});

test("执行器程序不存在时失败收尾，不能留下永久运行假象", async () => {
  const root = repo();
  ready(root);
  configure(root, (cfg) => {
    cfg.executors.agy.command = ["/nonexistent/task-executor"];
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "missing executor");
  success(run(root, "dispatch", "cancel-buy", "--detach"));
  const done = await finished(root);
  assert.equal(done.run.state, "failed");
  assert.match(done.run.error, /启动失败/);
});

test("预建同任务树也必须认领并保存基准，旧树不能假装恢复完成", () => {
  const root = repo(),
    base = ready(root);
  git(root, "worktree", "add", "-b", "task/cancel-buy", join(root, ".worktrees/cancel-buy"), base);
  success(run(root, "start", "cancel-buy", "--owner", "executor"));
  assert.ok(existsSync(join(root, "research/local/task-control/cancel-buy/definition.json")));
  assert.match(readFileSync(taskPath(join(root, ".worktrees/cancel-buy")), "utf8"), /> 状态：执行中/);
});

test("普通后端配置变化只提示，独立复跑产物被改后阻止验收", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  success(detachedScenario(root, "invalid", "dispatch", "cancel-buy"));
  await finished(root);
  const file = join(root, "nexus.config.json"),
    altered = JSON.parse(readFileSync(file, "utf8"));
  altered.worktree.postCreate = [[process.execPath, "-e", "process.exit(0)"]];
  writeFileSync(file, JSON.stringify(altered));
  commitAll(root, "ordinary worktree config");
  const start = run(root, "start", "cancel-buy", "--owner", "executor");
  success(start);
  assert.match(start.stderr, /项目配置已变化/);
  const clean = repo(),
    wt = delivered(clean),
    verified = success(run(clean, "verify", "cancel-buy"));
  writeFileSync(join(verified.output, "0/result.txt"), "tampered");
  assert.match(run(clean, "accept", "cancel-buy", "--review", review(clean, git(wt, "rev-parse", "HEAD"))).stderr, /产物.*变化/);
});

test("验收前置合入并回收后仍能派发下游任务", () => {
  const root = repo(),
    wt = delivered(root);
  success(run(root, "verify", "cancel-buy"));
  success(run(root, "accept", "cancel-buy", "--review", review(root, git(wt, "rev-parse", "HEAD"))));
  git(root, "merge", "--ff-only", "task/cancel-buy");
  git(root, "worktree", "remove", wt);
  ready(root, "follow-up");
  editTask(
    root,
    (s) => {
      s.dependencies = [{ id: "cancel-buy" }];
    },
    "follow-up",
  );
  git(root, "add", ".");
  git(root, "commit", "-m", "dependency after cleanup");
  assert.equal(run(root, "dispatch", "follow-up", "--dry-run").status, 0);
});
