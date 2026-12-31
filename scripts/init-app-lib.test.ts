import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { kitPackageNames, rewriteKitDeps } from "./init-app-lib.ts";

const KIT_NAMES = new Set(["@nexuskits/pwa", "@nexuskits/vite"]);

describe("kitPackageNames", () => {
  it("从 packages/ 读出全部 kit 包，含新增的 runtime", () => {
    expect([...kitPackageNames(join(import.meta.dirname, "../packages"))].sort()).toEqual([
      "@nexuskits/devflow",
      "@nexuskits/pwa",
      "@nexuskits/pwa-react",
      "@nexuskits/runtime",
      "@nexuskits/vite",
    ]);
  });
});

describe("rewriteKitDeps", () => {
  it("kit 包改写为 npm 精确版本号，其余原样", () => {
    const out = rewriteKitDeps(
      { name: "x", dependencies: { "@nexuskits/pwa": "workspace:*", react: "^19" }, devDependencies: { "@nexuskits/vite": "workspace:*" } },
      "0.18.0",
      KIT_NAMES,
    );
    expect(out.dependencies).toEqual({ "@nexuskits/pwa": "0.18.0", react: "^19" });
    expect(out.devDependencies).toEqual({ "@nexuskits/vite": "0.18.0" });
  });

  it("未知 workspace 依赖直接报错，不静默保留", () => {
    expect(() => rewriteKitDeps({ dependencies: { other: "workspace:*" } }, "0.18.0", KIT_NAMES)).toThrow(/未知的 workspace 依赖/);
  });
});
