import type { WebRequest, OnBeforeRequestListenerDetails } from "electron";

type Observer = (details: OnBeforeRequestListenerDetails) => void;
type RequestSource = Pick<WebRequest, "onBeforeRequest">;

interface SourceState {
  observers: Map<Observer, { urls: string[]; patterns: RegExp[] }>;
  /** 该 source 已显式安装全局阻断能力：即使没有任何观测者也必须保留 listener。 */
  blockingInstalled: boolean;
}

const sources = new Map<RequestSource, SourceState>();

/**
 * 全局阻断钩子（离线模式使用）：返回 true 时取消该请求。
 * 最高优先级，先于只读观测者执行。
 */
let globalBlockingHandler: ((details: OnBeforeRequestListenerDetails) => boolean) | undefined;

/**
 * 阻断生效时使用的 URL 过滤器：覆盖全部网络 scheme。
 * 修复原因：之前 listener 的 urls 只取观测者注册的过滤器，而观测者（资源管理器采集）是
 * 懒启动的——离线阻断在采集未开启、或采集 disposer 已执行后 registrations 为 {urls:[]}，
 * 空过滤器匹配不到任何请求，导致阻断静默失效。安装阻断的 source 一律使用全量过滤器。
 */
const BLOCKING_URL_FILTERS = ["*://*/*", "ws://*/*", "wss://*/*"];

export function setGlobalBlockingBeforeRequest(
  handler: ((details: OnBeforeRequestListenerDetails) => boolean) | undefined,
): void {
  globalBlockingHandler = handler;
  // 立即应用最新的阻断策略到所有已安装阻断的 source。
  for (const [source, state] of sources) {
    if (state.blockingInstalled) updateSource(source);
  }
}

/** 对指定 session 的 webRequest 安装全局阻断；幂等，可配合 app "session-created" 覆盖动态分区。 */
export function installGlobalBlockingBeforeRequest(source: RequestSource): void {
  const state = getSourceState(source);
  state.blockingInstalled = true;
  updateSource(source);
}

/** 卸载指定 source 的阻断能力；观测者仍在时恢复为仅观测 listener。 */
export function uninstallGlobalBlockingBeforeRequest(source: RequestSource): void {
  const state = sources.get(source);
  if (!state || !state.blockingInstalled) return;
  state.blockingInstalled = false;
  updateSource(source);
}

function getSourceState(source: RequestSource): SourceState {
  let state = sources.get(source);
  if (!state) {
    state = { observers: new Map(), blockingInstalled: false };
    sources.set(source, state);
  }
  return state;
}

/** Electron 同一事件只保留最后一个 listener，观测者必须共用这个只读分发入口。 */
export function subscribeBeforeRequest(
  source: RequestSource,
  urls: string[],
  observer: Observer,
): () => void {
  const state = getSourceState(source);
  const patterns = urls.map(
    (pattern) =>
      new RegExp(
        `^${pattern
          .split("*")
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join(".*")}$`,
      ),
  );
  state.observers.set(observer, { urls, patterns });
  updateSource(source);
  return () => {
    state.observers.delete(observer);
    updateSource(source);
  };
}

function updateSource(source: RequestSource): void {
  const state = sources.get(source);
  if (!state) return;
  const blockingActive = state.blockingInstalled && Boolean(globalBlockingHandler);
  if (!blockingActive && !state.observers.size) {
    source.onBeforeRequest(null);
    sources.delete(source);
    return;
  }
  const urls = blockingActive
    ? BLOCKING_URL_FILTERS
    : [...new Set([...state.observers.values()].flatMap((entry) => entry.urls))];
  source.onBeforeRequest({ urls }, (details, callback) => {
    // 离线模式：默认全拒（放行本地与订阅模型域），官网域必挡（最高优先级）。
    if (blockingActive && globalBlockingHandler?.(details)) {
      callback({ cancel: true });
      return;
    }
    callback({});
    for (const [listener, entry] of state.observers) {
      try {
        if (entry.patterns.some((pattern) => pattern.test(details.url))) listener(details);
      } catch {
        /* 观测错误不得阻断网络或其他观测者 */
      }
    }
  });
}
