/**
 * 离线本地远控 relay（specs/offline-mode.md 规则 8）对外契约。
 * 仿真上游 V2 协议最小集（@zcode/shared/web-remote-relay contract 的服务端面），
 * 让桌面 device 与手机 terminal 在局域网内闭环配对，不触官网。
 */
import type { WebRemoteControlRelayV2Role } from "@zcode/shared/web-remote-relay";

export interface LocalRelayLogger {
  info: (message: string) => void;
  warn: (message: string) => void;
}

export interface LocalRelayServerOptions {
  /** 监听地址，默认 0.0.0.0（手机从局域网访问）。 */
  host?: string;
  /** 固定端口；默认 0 由系统分配。 */
  port?: number;
  /** 远控 SPA 静态目录覆盖（测试注入用）；默认解析 extraResources/web/dist。 */
  webRemoteDistDir?: string;
  logger?: LocalRelayLogger;
}

export interface LocalRelayServerHandle {
  /** HTTP origin（桌面侧 V2Http baseUrl 与 endpointOrigin 用它）。 */
  origin: string;
  /** 完整 device WS 基址：http(s)→ws 映射 + /api/v1/remote/ws2。 */
  relayWsUrl: string;
  /** 手机页 URL：http://<lan-ip>:<port>/remote/v4?lp2p=1（QR 内容）。 */
  mobileUrl: string;
  port: number;
  lanIp: string;
  /** 签发仿真一次性 WS token；生产路径由 HTTP /api/v1/remote/token 自行调用。 */
  issueToken(role: WebRemoteControlRelayV2Role): string;
  close(): Promise<void>;
}
