import { afterEach, describe, expect, it, vi } from "vitest";

const appMock = vi.hoisted(() => ({ relaunch: vi.fn(), releaseSingleInstanceLock: vi.fn() }));
const unrefMock = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn(() => ({ unref: unrefMock })));
vi.mock("electron", () => ({ app: appMock }));
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

const ENV = "ZCODE_OFFLINE_ALLOW_OFFICIAL_API";
// 模块在 import 时捕获启动 env（早于 whenReady 注入），每个用例重置模块以控制捕获值。
const load = async () => {
  vi.resetModules();
  return (await import("../src/main/desktopAppRelaunch.js")).relaunchDesktopApp;
};

describe("relaunchDesktopApp", () => {
  const originalArgv = process.argv;
  afterEach(() => {
    appMock.relaunch.mockClear();
    appMock.releaseSingleInstanceLock.mockClear();
    spawnMock.mockClear();
    unrefMock.mockClear();
    process.argv = originalArgv;
    delete process.env.APPIMAGE;
    delete process.env[ENV];
  });

  it("AppImage 形态用 Node spawn 指回安装包本体，避开 app.relaunch 的 no_new_privs 导致 fusermount 失败", async () => {
    process.env.APPIMAGE = "/home/user/ZCode Preview-3.15.1-linux-x86_64.AppImage";
    process.argv = ["/tmp/.mount_ZCode abc/zcode-preview", "--remote-debugging-port=9222"];
    const relaunch = await load();
    relaunch();
    expect(appMock.relaunch).not.toHaveBeenCalled();
    expect(appMock.releaseSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith(
      "/home/user/ZCode Preview-3.15.1-linux-x86_64.AppImage",
      ["--remote-debugging-port=9222"],
      { detached: true, stdio: "ignore" },
    );
    expect(unrefMock).toHaveBeenCalledTimes(1);
  });

  it("非 AppImage 形态保持默认 app.relaunch，不走 Node spawn", async () => {
    const relaunch = await load();
    relaunch();
    expect(appMock.relaunch).toHaveBeenCalledTimes(1);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(appMock.releaseSingleInstanceLock).not.toHaveBeenCalled();
  });

  it("启动未显式设置开关 env 时，relaunch 前删除 bootstrap 注入值，避免子进程误判 envLocked", async () => {
    const relaunch = await load();
    process.env.APPIMAGE = "/home/user/ZCode.AppImage";
    process.env[ENV] = "1";
    relaunch();
    expect(process.env[ENV]).toBeUndefined();
  });

  it("启动显式设置开关 env 时，relaunch 前还原为该启动值（保留用户显式选择）", async () => {
    process.env[ENV] = "1";
    const relaunch = await load();
    process.env.APPIMAGE = "/home/user/ZCode.AppImage";
    process.env[ENV] = "0";
    relaunch();
    expect(process.env[ENV]).toBe("1");
  });
});