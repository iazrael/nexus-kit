import { createHash as cryptoHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import {
  cli,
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
  roots,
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
