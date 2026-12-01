import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * 桌面构建期可选能力的唯一解析入口：ARMS RUM 上报、事件上报、自动更新。
 * 优先级：构建进程环境变量 > config/private/build-defaults.json（仅内部仓库存在）> 关闭。
 * 规则见 docs/desktop/build-time-optional-capabilities.md。
 */
export const PRIVATE_BUILD_DEFAULTS_PATH = resolve(
  import.meta.dirname,
  "../config/private/build-defaults.json",
);

const ENABLED_VALUES = new Set(["1", "true", "yes"]);

async function readPrivateDefaults(path) {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`构建期私有默认配置必须是 JSON 对象：${path}`);
    }
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

function pickValue(env, defaults, key) {
  // 环境变量显式设置（包括空字符串）时优先，空字符串表示关闭该项能力
  if (typeof env[key] === "string") return env[key].trim();
  const value = defaults[key];
  return typeof value === "string" ? value.trim() : "";
}

export async function resolveBuildTimeConfig(
  env = process.env,
  { defaultsPath = PRIVATE_BUILD_DEFAULTS_PATH } = {},
) {
  const defaults = await readPrivateDefaults(defaultsPath);
  // 离线构建：强制关闭遥测与自动更新，不读取任何内部私有默认值。
  const offlineBuild = ENABLED_VALUES.has(
    (env.ZCODE_OFFLINE_BUILD ?? "").trim().toLowerCase(),
  );
  if (offlineBuild) {
    return {
      armsRumEndpoint: "",
      telemetryReportEndpoint: "",
      autoUpdateEnabled: false,
      offlineBuild: true,
    };
  }
  return {
    armsRumEndpoint: pickValue(env, defaults, "ZCODE_ARMS_RUM_ENDPOINT"),
    telemetryReportEndpoint: pickValue(env, defaults, "ZCODE_TELEMETRY_REPORT_ENDPOINT"),
    autoUpdateEnabled: ENABLED_VALUES.has(
      pickValue(env, defaults, "ZCODE_AUTO_UPDATE").toLowerCase(),
    ),
    offlineBuild: false,
  };
}

export function createBuildTimeConfigDefines(config) {
  return {
    __ZCODE_ARMS_RUM_ENDPOINT__: JSON.stringify(config.armsRumEndpoint),
    __ZCODE_TELEMETRY_REPORT_ENDPOINT__: JSON.stringify(config.telemetryReportEndpoint),
    __ZCODE_AUTO_UPDATE_ENABLED__: JSON.stringify(config.autoUpdateEnabled),
    // 编译期"离线构建"标记：用 ZCODE_OFFLINE_BUILD=1 构建的包，默认（双击）即离线，
    // 运行时仍可用 ZCODE_OFFLINE=0 退出离线。见 @zcode/shared offline.ts。
    __ZCODE_OFFLINE_BUILD_ENABLED__: JSON.stringify(config.offlineBuild),
  };
}

/**
 * 桌面构建是否产出"强制离线"包。读取构建进程环境变量 ZCODE_OFFLINE_BUILD。
 * 离线包会一并关闭远控对 Z.ai relay 的依赖（运行时由 ZCODE_OFFLINE 控制），
 * 此处仅用于编译期把遥测/更新端点置空。
 */
export function isOfflineBuildEnv(env = process.env) {
  return ENABLED_VALUES.has((env.ZCODE_OFFLINE_BUILD ?? "").trim().toLowerCase());
}
