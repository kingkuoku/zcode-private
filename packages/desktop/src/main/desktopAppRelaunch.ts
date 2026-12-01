import { spawn } from "node:child_process";
import { app } from "electron";
import { ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV } from "@zcode/shared";

// 本模块经静态 import 在 whenReady 的 GUI 开关 env 注入之前求值，此处捕获的是用户真实启动 env。
const originalOfficialApiLaunchEnv = process.env[ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV];

/**
 * Bugfix: AppImage 形态不能用 app.relaunch()。它经 Chromium base::LaunchApp 拉起子进程，
 * 会给子进程置 PR_SET_NO_NEW_PRIVS=1；而 AppImage 依赖 setuid 的 fusermount 做 FUSE 挂载，
 * no_new_privs 阻止 setuid 提权，重启实例 "Cannot mount AppImage" 在 Electron 启动前秒退
 * （登录开关重启实测：主进程 NoNewPrivs=0、relaunch 子进程=1、无挂载目录、无 crash-capture 日志）。
 * 改用 Node child_process.spawn：普通 fork/exec 继承主进程的 NoNewPrivs=0，fusermount 可正常提权挂载。
 * detached + unref 让新实例脱离当前进程组独立存活；stdio ignore 避免持有旧进程的管道。
 * 拉起前先释放单实例锁：Node spawn 在旧进程退出前就启动新实例，避免新实例 requestSingleInstanceLock
 * 时旧实例仍持锁而被静默 quit。非 AppImage 形态无 FUSE 依赖，保持 app.relaunch() 默认行为。
 */
export function relaunchDesktopApp(): void {
  // Bugfix: bootstrap 会把设置值注入 process.env（index.ts whenReady）；若原样带给 relaunch 子进程，
  // 子进程 resolveOfflineOfficialApiBootstrap 会把注入值当成"用户显式启动 env"而误锁 GUI（envLocked）。
  // 调用方紧随其后即退出，这里先还原为真实启动 env：原本未设置则删除（子进程重新按设置推导），
  // 原本显式设置则保留。app.relaunch 与 spawn 都继承还原后的 process.env，两条路径一致。
  if (originalOfficialApiLaunchEnv === undefined) {
    delete process.env[ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV];
  } else {
    process.env[ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV] = originalOfficialApiLaunchEnv;
  }

  const appImagePath = process.env.APPIMAGE;
  if (!appImagePath) {
    app.relaunch();
    return;
  }

  app.releaseSingleInstanceLock();
  const child = spawn(appImagePath, process.argv.slice(1), {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}
