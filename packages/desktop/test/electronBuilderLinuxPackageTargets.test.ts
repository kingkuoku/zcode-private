import { describe, expect, it } from "vitest";
import desktopBuilderConfig from "../electron-builder.config.js";
import { resolveDesktopProductIdentity } from "../scripts/desktop-product-identity.mjs";

// Linux 打包目标契约：本地/离线分发只产出 AppImage 与 deb（rpm/pacman 已按产品决定移除）。
// latest.yml / electron-updater 在 Linux 上固定以 AppImage 作为更新产物，
// scripts/upload-oss.sh 也按 AppImage 解析更新元数据，因此 AppImage 必须保留。
describe("electron-builder Linux 打包目标", () => {
  it("prerelease 也生成统一的 latest.yml", () => {
    expect(desktopBuilderConfig.detectUpdateChannel).toBe(false);
  });

  it("Linux 只产出 AppImage 与 deb 安装包", () => {
    const targets = desktopBuilderConfig.linux?.target ?? [];

    expect(targets).toEqual(["AppImage", "deb"]);
  });

  it("deb 的 packageName 按 flavor 拆分", () => {
    // 生产版与 Preview 必须是两个独立系统包：若复用默认包名，
    // apt 会把另一 flavor 的安装当成升级替换。
    const identity = resolveDesktopProductIdentity();

    expect(desktopBuilderConfig.deb?.packageName).toBe(identity.linuxPackageName);
  });
});
