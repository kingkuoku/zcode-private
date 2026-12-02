/**
 * web-remote-relay-local 标准调用示例：离线远控的 manager 分支就是这份模仿对象。
 */
import { startLocalRelayServer, type LocalRelayServerHandle } from "./index.js";

export async function exampleLocalRelayLifecycle(logger?: {
  info: (message: string, ...args: unknown[]) => void;
  warn: (message: string, ...args: unknown[]) => void;
}): Promise<{ relayWsUrl: string; mobileUrl: string; stop: () => Promise<void> }> {
  const server: LocalRelayServerHandle = await startLocalRelayServer({ logger });
  return {
    relayWsUrl: server.relayWsUrl,
    mobileUrl: server.mobileUrl,
    stop: () => server.close(),
  };
}
