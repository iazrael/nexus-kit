import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import {
  cli,
  configure,
  delivered,
  detachedScenario,
  editTask,
  executorConfig,
  finished,
  git,
  ready,
  repo,
  review,
  roots,
  run,
  success,
  taskPath,
} from "./task-test-helpers.mjs";

test("范围变更直接在原树和原会话继续，不必刷新定义", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  success(detachedScenario(root, "fail", "dispatch", "cancel-buy"));
  await finished(root);
  const wt = join(root, ".worktrees/cancel-buy");
  editTask(wt, (s) => {
    s.scope = "取消与返回路径";
  });
  git(wt, "add", ".");
  git(wt, "commit", "-m", "approved scope");
  const resumed = success(detachedScenario(root, "complete", "resume", "cancel-buy", "--conversation", "fixture-session"));
  const prompt = readFileSync(join(resumed.runDir, "prompt.txt"), "utf8");
  assert.ok(prompt.includes(`任务：${taskPath(wt)}`));
  assert.ok(prompt.includes(join(wt, "tasks/协作规则.md")));
  assert.equal((await finished(root)).status, "待验收");
  assert.match(readFileSync(taskPath(wt), "utf8"), /取消与返回路径/);
});

test("续跑返回错误会话时保留原会话标识", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  success(detachedScenario(root, "fail", "dispatch", "cancel-buy"));
  await finished(root);
  success(detachedScenario(root, "wrong-session", "resume", "cancel-buy", "--conversation", "fixture-session"));
  const result = await finished(root);
  assert.equal(result.run.state, "failed");
  assert.equal(result.run.conversationId, "fixture-session");
  assert.equal(result.run.reportedConversationId, "wrong-session");
});

test("硬期限结束确认忽略 TERM 的后代也退出，才释放任务", async (t) => {
  const root = repo();
  ready(root);
  executorConfig(root);
  configure(root, (cfg) => {
    cfg.hardTimeoutMinutes = 0.02;
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "group deadline");
  const pidFile = join(root, "research/local/orphan.pid");
  mkdirSync(dirname(pidFile), { recursive: true });
  const r = spawnSync(process.execPath, [cli, "task", "dispatch", "cancel-buy", "--detach"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      TASK_TEST_SCENARIO: "orphan",
      TASK_TEST_PID_FILE: pidFile,
    },
  });
  success(r);
  const done = await finished(root);
  assert.equal(done.run.state, "interrupted");
  assert.ok(existsSync(pidFile));
  const pid = Number(readFileSync(pidFile, "utf8"));
  t.after(() => {
    try {
      process.kill(pid, "SIGKILL");
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
  });
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("输入软链越界仍拒绝，规则和普通配置漂移仅提示", async () => {
  const { symlinkSync } = await import("node:fs");
  const root = repo();
  ready(root);
  const external = mkdtempSync(join(tmpdir(), "sw-task-external-"));
  roots.push(external);
  symlinkSync(external, join(root, "linked"));
  editTask(root, (s) => {
    s.inputs = [{ path: "linked/output.txt", sha256: "0".repeat(64) }];
  });
  assert.match(run(root, "dispatch", "cancel-buy", "--dry-run").stderr, /越界/);
  assert.equal(existsSync(join(external, "output.txt")), false);
  git(root, "checkout", "--", "tasks/cancel-buy.md");
  rmSync(join(root, "linked"));
  success(run(root, "start", "cancel-buy", "--owner", "executor"));
  const wt = join(root, ".worktrees/cancel-buy");
  writeFileSync(join(wt, "tasks/协作规则.md"), "changed");
  assert.match(run(root, "start", "cancel-buy", "--owner", "executor").stderr, /公共规则已变化/);
  git(wt, "checkout", "--", "tasks/协作规则.md");
  configure(wt, (cfg) => {
    cfg.executors.agy.model = "changed";
  });
  assert.match(run(root, "start", "cancel-buy", "--owner", "executor").stderr, /项目配置已变化|后端配置已变化/);
});

test("产品评审缺失、验证材料改动以及未交付状态不能验收", () => {
  const root = repo();
  ready(root);
  editTask(root, (s) => {
    s.productReviewRequired = true;
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "product review required");
  success(run(root, "start", "cancel-buy", "--owner", "executor"));
  assert.match(run(root, "verify", "cancel-buy").stderr, /待验收/);
  const wt = join(root, ".worktrees/cancel-buy");
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  writeFileSync(taskPath(wt), readFileSync(taskPath(wt), "utf8").replace("> 状态：执行中", "> 状态：待验收"));
  git(wt, "add", ".");
  git(wt, "commit", "-m", "delivery");
  const verified = success(run(root, "verify", "cancel-buy")),
    head = git(wt, "rev-parse", "HEAD"),
    r = review(root, head);
  assert.match(run(root, "accept", "cancel-buy", "--review", r).stderr, /product/);
  const value = JSON.parse(readFileSync(r, "utf8"));
  value.product = {
    passed: true,
    reviewer: "product-reviewer",
    record: "cancel journey verified",
  };
  writeFileSync(r, JSON.stringify(value));
  writeFileSync(verified.receipt, readFileSync(verified.receipt, "utf8") + " ");
  assert.match(run(root, "accept", "cancel-buy", "--review", r).stderr, /材料指纹变化/);
  success(run(root, "verify", "cancel-buy"));
  assert.equal(run(root, "accept", "cancel-buy", "--review", r).status, 0);
});

test("任务与项目输入错误有清晰错误，配置不完整不默默套默认", () => {
  for (const mutation of [
    (cfg) => {
      cfg.version = 2;
    },
    (cfg) => {
      cfg.executors.agy.effort = "typo";
    },
    (cfg) => {
      cfg.rules = [];
    },
    (cfg) => {
      cfg.budgetMinutes = -1;
    },
    (cfg) => {
      cfg.executors.agy.command = [];
    },
  ]) {
    const root = repo();
    configure(root, mutation);
    assert.notEqual(run(root, "status").status, 0);
  }
  const root = repo();
  ready(root);
  writeFileSync(join(root, "nexus.config.json"), "{bad json");
  assert.match(run(root, "status").stderr, /JSON/);
  git(root, "checkout", "--", "nexus.config.json");
  const original = readFileSync(taskPath(root), "utf8");
  for (const mutation of [
    (s) => {
      s.execution = { effort: "typo" };
    },
    (s) => {
      s.execution = { mode: "typo" };
    },
    (s) => {
      s.inputs = [{ path: "missing.bin", sha256: "a".repeat(64) }];
    },
  ]) {
    writeFileSync(taskPath(root), original);
    editTask(root, mutation);
    git(root, "add", ".");
    git(root, "commit", "-m", "invalid task");
    assert.notEqual(run(root, "dispatch", "cancel-buy", "--dry-run").status, 0);
  }
});

test("真实 agy 大写 SUCCESS 被识别为成功", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  success(detachedScenario(root, "uppercase", "dispatch", "cancel-buy"));
  const done = await finished(root);
  assert.equal(done.run.state, "completed");
});

test("Git 索引忽略标记不能让未提交字节冒充被验收提交", () => {
  const root = repo(),
    wt = delivered(root);
  writeFileSync(join(wt, "artifact.txt"), "wrong committed");
  git(wt, "add", ".");
  git(wt, "commit", "-m", "wrong bytes");
  git(wt, "update-index", "--assume-unchanged", "artifact.txt");
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  assert.equal(git(wt, "status", "--porcelain"), "");
  assert.match(run(root, "verify", "cancel-buy").stderr, /索引.*忽略/);
});

test("验证脚本忽略 TERM 时仍按期限退出，留下失败记录并释放锁", () => {
  const root = repo();
  ready(root);
  editTask(root, (s) => {
    s.verify = [
      {
        name: "ignore-term",
        timeoutSeconds: 0.05,
        argv: [process.execPath, "-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],
      },
    ];
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "verification timeout");
  success(run(root, "start", "cancel-buy", "--owner", "executor"));
  const wt = join(root, ".worktrees/cancel-buy");
  writeFileSync(taskPath(wt), readFileSync(taskPath(wt), "utf8").replace("> 状态：执行中", "> 状态：待验收"));
  git(wt, "add", ".");
  git(wt, "commit", "-m", "delivery");
  const r = run(root, "verify", "cancel-buy");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /超时|期限/);
  assert.equal(existsSync(join(root, "research/local/task-control/cancel-buy/operation.lock")), false);
  const pointer = JSON.parse(readFileSync(join(root, "research/local/task-control/cancel-buy/latest-verify.json"), "utf8")),
    receipt = JSON.parse(readFileSync(pointer.file, "utf8"));
  assert.equal(receipt.passed, false);
  assert.equal(receipt.commands[0].timedOut, true);
});

test("复跑输出目录自身是软链时拒绝，不能读仓库外证据", async () => {
  const root = repo();
  ready(root);
  const outside = mkdtempSync(join(tmpdir(), "sw-output-external-"));
  roots.push(outside);
  writeFileSync(join(outside, "evidence.txt"), "external");
  editTask(root, (s) => {
    s.verify = [
      {
        name: "output-link",
        argv: [
          process.execPath,
          "-e",
          `const fs=require('fs');const p=process.env.TASK_VERIFY_OUTPUT;fs.rmdirSync(p);fs.symlinkSync(${JSON.stringify(outside)},p)`,
        ],
      },
    ];
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "output symlink");
  success(run(root, "start", "cancel-buy", "--owner", "executor"));
  const wt = join(root, ".worktrees/cancel-buy");
  writeFileSync(taskPath(wt), readFileSync(taskPath(wt), "utf8").replace("> 状态：执行中", "> 状态：待验收"));
  git(wt, "add", ".");
  git(wt, "commit", "-m", "delivery");
  const r = run(root, "verify", "cancel-buy");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /软链/);
});
