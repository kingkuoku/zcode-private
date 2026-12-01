/**
 * 离线模式：彻底切断 ZCode 对官网（Z.ai / 智谱云基础设施）及一切外部服务的连接。
 *
 * 规则（默认全拒，spec 见 specs/offline-mode.md）：
 *  - 官网根域永远拦截：所有 *.z.ai 与 *.codegeex.cn 子域（含未来新增），白名单也不能放行；
 *    唯一例外：独立开关 ZCODE_OFFLINE_ALLOW_OFFICIAL_API=1 时放行（恢复登录/活动额度/官网模型 API，
 *    遥测/CDN/自动更新/官网 relay 仍保持离线禁用）。
 *  - 放行：localhost / 回环 / 私有网段 / *.local（本地 P2P 远控、本地静态资源、本地模型），
 *    以及订阅模型 provider 根域（内置 bigmodel.cn；自定义经 ZCODE_OFFLINE_ALLOW_HOSTS 追加）。
 *  - 其余 http/https/ws/wss 出网一律取消：遥测、更新 feed、GitHub、插件 CDN、内置浏览器外部站点。
 *  - 模型调用如需官网之外的第三方 provider，把其主机加入 ZCODE_OFFLINE_ALLOW_HOSTS（逗号分隔，
 *    支持裸主机或根域后缀，如 "openrouter.ai,.internal-model.corp"）。
 *
 * 由运行时环境变量 ZCODE_OFFLINE=1 控制；未显式设置时，ZCODE_OFFLINE_BUILD=1 构建的包默认离线。
 */

export const ZCODE_OFFLINE_ENV = "ZCODE_OFFLINE";
export const ZCODE_OFFLINE_BUILD_ENV = "ZCODE_OFFLINE_BUILD";
/** 离线模式下额外放行的主机/根域后缀（逗号分隔），用于第三方订阅模型 provider 出网。 */
export const ZCODE_OFFLINE_ALLOW_HOSTS_ENV = "ZCODE_OFFLINE_ALLOW_HOSTS";
/**
 * 独立开关：离线模式下恢复官网 API（登录、活动额度领取、z.ai 订阅模型调用）。
 * 只影响官网域的网络放行与 endpoint 解析；遥测/CDN/自动更新/官网 relay 仍按离线禁用。
 */
export const ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV = "ZCODE_OFFLINE_ALLOW_OFFICIAL_API";

const OFFLINE_ENABLED_VALUES = new Set(["1", "true", "yes", "on"]);

function isOfflineFlagEnabled(value: string | undefined): boolean {
  if (!value) return false;
  return OFFLINE_ENABLED_VALUES.has(value.trim().toLowerCase());
}

// 编译期常量：本次构建是否以 ZCODE_OFFLINE_BUILD=1 产出"离线包"。
// 由构建脚本通过 __ZCODE_OFFLINE_BUILD_ENABLED__ define 注入；未注入（dev/测试/web 不带该 define）时默认 false。
declare const __ZCODE_OFFLINE_BUILD_ENABLED__: boolean;
const ZCODE_OFFLINE_BUILD_ENABLED: boolean =
  typeof __ZCODE_OFFLINE_BUILD_ENABLED__ !== "undefined" ? __ZCODE_OFFLINE_BUILD_ENABLED__ : false;

/**
 * 运行时是否处于离线模式。
 * 优先级：运行时显式 ZCODE_OFFLINE（含 =0 关闭）> 编译期"离线构建"默认离线（双击即离线）。
 */
export function isOfflineMode(): boolean {
  if (typeof process === "undefined" || !process.env) return false;
  const raw = process.env[ZCODE_OFFLINE_ENV];
  if (raw !== undefined) return isOfflineFlagEnabled(raw);
  return ZCODE_OFFLINE_BUILD_ENABLED;
}

/** 构建期是否产出"强制离线"的包（遥测/更新在编译期直接置空）。 */
export function isOfflineBuild(): boolean {
  if (typeof process === "undefined" || !process.env) return false;
  return isOfflineFlagEnabled(process.env[ZCODE_OFFLINE_BUILD_ENV]);
}

/**
 * 独立开关是否打开：离线模式下恢复官网 API 出网与真实 endpoint。
 * 仅读取开关本身；是否离线由调用方结合 isOfflineMode() 判断（在线模式下开关无作用）。
 */
export function isOfflineOfficialApiAllowed(
  env: NodeJS.ProcessEnv | undefined = typeof process !== "undefined" ? process.env : undefined,
): boolean {
  return isOfflineFlagEnabled(env?.[ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV]);
}

/**
 * GUI 开关的启动注入裁决（spec 规则 7）：Main 在 whenReady 读到设置后、网络策略与 Host fork 前调用一次。
 * 启动 env 显式设置（非空）时 env 优先且 GUI 锁定；否则按持久化设置写入 env；设置缺失不写（默认关）。
 * 不做运行时热更新：Host endpoint env 在 fork 时烘焙，切换必须重启应用。
 */
export function resolveOfflineOfficialApiBootstrap(params: {
  stored: boolean | undefined;
  env: NodeJS.ProcessEnv;
}): { envValue: string | undefined; envLocked: boolean } {
  const explicit = params.env[ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV];
  if (explicit !== undefined && explicit.trim() !== "") {
    return { envValue: undefined, envLocked: true };
  }
  if (params.stored === undefined) {
    return { envValue: undefined, envLocked: false };
  }
  return { envValue: params.stored ? "1" : "0", envLocked: false };
}

/**
 * 官网根域：按根域后缀匹配拦截全部子域。
 * 修复原因：之前逐个列挙 zcode.z.ai / api.z.ai 等精确子域，zcode-test.z.ai 这类
 * 未列挙的官方子域会漏网；改为根域后缀后，官网任何新旧子域默认在拦截面内。
 */
export const OFFLINE_BLOCKED_HOST_SUFFIXES: readonly string[] = ["z.ai", "codegeex.cn"];

/** 订阅模型 provider 根域默认放行（用户规则：官网拦截不含模型 API 域）。 */
export const OFFLINE_ALLOWED_MODEL_HOST_SUFFIXES: readonly string[] = ["bigmodel.cn"];

function hostMatchesSuffix(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

/** 回环 / 私有网段 / mDNS：本地 P2P 远控与本地模型 endpoint 的出网目标。 */
function isLocalOrPrivateHost(host: string): boolean {
  if (host === "localhost" || host === "::1" || host === "") return true;
  if (host.endsWith(".local") || host.endsWith(".localhost")) return true;
  if (host.startsWith("127.")) return true;
  if (host.startsWith("10.") || host.startsWith("192.168.") || host.startsWith("169.254.")) {
    return true;
  }
  if (host.startsWith("172.")) {
    const second = Number(host.split(".")[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function parseAllowHostsEnv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((entry) => entry.trim().replace(/^\./, "").toLowerCase())
    .filter(Boolean);
}

/** 判断离线模式下某个请求 URL 是否应当被阻断（默认全拒 + 本地/订阅模型白名单）。 */
export function shouldBlockOfflineRequest(
  url: string | undefined,
  env: NodeJS.ProcessEnv | undefined = typeof process !== "undefined" ? process.env : undefined,
): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  // webRequest 只承载网络 scheme；非网络协议（file/data/blob 等若出现）不在拦截职责内。
  if (!["http", "https", "ws", "wss"].includes(scheme)) return false;
  const host = parsed.hostname.toLowerCase();
  // 官网根域优先级最高：即使误入白名单也必须拦截；
  // 唯一例外是独立开关 ZCODE_OFFLINE_ALLOW_OFFICIAL_API（恢复登录/额度/官网模型 API）。
  if (OFFLINE_BLOCKED_HOST_SUFFIXES.some((suffix) => hostMatchesSuffix(host, suffix))) {
    return !isOfflineOfficialApiAllowed(env);
  }
  if (isLocalOrPrivateHost(host)) return false;
  if (OFFLINE_ALLOWED_MODEL_HOST_SUFFIXES.some((suffix) => hostMatchesSuffix(host, suffix))) {
    return false;
  }
  if (
    parseAllowHostsEnv(env?.[ZCODE_OFFLINE_ALLOW_HOSTS_ENV]).some((suffix) =>
      hostMatchesSuffix(host, suffix),
    )
  ) {
    return false;
  }
  // 默认全拒：其余外部域（遥测、更新 feed、GitHub、插件 CDN 等）一律阻断。
  return true;
}
