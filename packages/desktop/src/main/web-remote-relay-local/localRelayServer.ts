/**
 * 本地 V2 远控 relay 仿真（specs/offline-mode.md 规则 8）。
 *
 * 单端口同 serve：HTTP API（token/device 注册表/通知桩）+ 手机 SPA 静态 + WS upgrade
 * （/api/v1/remote/ws2），与官网 relay 对两端完全同构——手机侧 transport 按
 * window.location.origin 构造 URL，同源即闭环。
 *
 * 数据路径：手机 terminal --ws--> 本服务 --data 透传--> 桌面 device transport --MessagePort--> host。
 * 安全边界：局域网 + 扫码授权（device_sid 只在 QR 里）+ 一次性 token + device 槽回环锁定。
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type {
  WebRemoteControlRelayV2IncomingMessage,
  WebRemoteControlRelayV2OutgoingMessage,
  WebRemoteControlRelayV2Role,
} from "@zcode/shared/web-remote-relay";
import { parseWebRemoteControlRelayV2OutgoingMessage } from "@zcode/shared/web-remote-relay";
import { WEB_REMOTE_CONTROL_RELAY_V2_WS_PATH } from "@zcode/shared/web-remote-relay";
import type { LocalRelayServerHandle, LocalRelayServerOptions } from "./contract.js";

const TOKEN_TTL_SECONDS = 60;
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
  ".txt": "text/plain",
};
const NULL_LOGGER = {
  info: () => {},
  warn: () => {},
};

/** 仿真一次性 token：16 字节 Base64URL（22 字符，末位落在 [AQgw]），与官网 token 正则一致。 */
function createRelayToken(): string {
  return randomBytes(16).toString("base64url");
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const host = address.startsWith("::ffff:") ? address.slice(7) : address;
  return host === "::1" || host === "localhost" || host.startsWith("127.");
}

export function resolveLanIpv4(): string {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const ni of interfaces[name] ?? []) {
      if (ni.family === "IPv4" && !ni.internal) return ni.address;
    }
  }
  return "127.0.0.1";
}

/** 打包态 extraResources/web-remote-control 优先；开发态回退仓库 packages/web/dist。 */
export function resolveWebRemoteDistDir(): string {
  const candidates: string[] = [];
  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, "web-remote-control"));
  }
  const here = dirname(fileURLToPath(import.meta.url));
  for (const depth of [3, 4, 5]) {
    candidates.push(join(here, ...Array<string>(depth).fill(".."), "web", "dist"));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0] ?? "";
}

interface DeviceRecord {
  deviceSid: string;
  deviceMid: string;
  createdAtSeconds: number;
  meta: { name?: string; platform?: string; version?: string };
}

export async function startLocalRelayServer(
  options: LocalRelayServerOptions = {},
): Promise<LocalRelayServerHandle> {
  const host = options.host ?? "0.0.0.0";
  const logger = options.logger ?? NULL_LOGGER;
  const distDir = options.webRemoteDistDir ?? resolveWebRemoteDistDir();

  // 状态所有者：单设备槽 + 单终端槽（与"一台桌面一个远控窗口对一台手机"的产品形态一致）。
  let device: DeviceRecord | null = null;
  let deviceSocket: WebSocket | null = null;
  let terminalSocket: WebSocket | null = null;
  let terminalSid = "";
  /** token → {role, expiresAtMs}；WS upgrade 时消费（一次性），过期与未知一律 AUTH_FAILED。 */
  const issuedTokens = new Map<
    string,
    { role: WebRemoteControlRelayV2Role; expiresAtMs: number }
  >();

  function issueToken(role: WebRemoteControlRelayV2Role): string {
    const token = createRelayToken();
    issuedTokens.set(token, { role, expiresAtMs: Date.now() + TOKEN_TTL_SECONDS * 1000 });
    return token;
  }

  function sendJson(socket: WebSocket | null, message: WebRemoteControlRelayV2IncomingMessage) {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  function pairStatus(): "waiting" | "matched" {
    return deviceSocket && terminalSocket ? "matched" : "waiting";
  }

  function broadcastPairStatus() {
    const status = pairStatus();
    sendJson(deviceSocket, {
      type: "pair_status_ack",
      pair_status: status,
      ...(terminalSocket ? { terminal_sid: terminalSid } : {}),
      server_ts: Math.floor(Date.now() / 1000),
    });
    if (terminalSocket) {
      sendJson(terminalSocket, {
        type: "pair_status_ack",
        pair_status: status,
        terminal_sid: terminalSid,
        server_ts: Math.floor(Date.now() / 1000),
      });
    }
  }

  function relayData(from: WebSocket | null, payload: unknown) {
    const target = from === deviceSocket ? terminalSocket : deviceSocket;
    if (!target || target.readyState !== WebSocket.OPEN || !from) return;
    // 入站 strict schema 不允许透传 client_ts，重封装为服务端帧。
    target.send(
      JSON.stringify({
        type: "data",
        payload,
        server_ts: Math.floor(Date.now() / 1000),
      }),
    );
  }

  const httpServer: HttpServer = createServer((req, res) => {
    void handleHttp(req, res);
  });

  async function handleHttp(req: IncomingMessage, res: import("node:http").ServerResponse) {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const path = url.pathname;
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };
    const okEnvelope = (data: unknown) => json(200, { code: 0, msg: "ok", data });
    const fromLoopback = isLoopbackAddress(req.socket.remoteAddress);

    const readBody = async (): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      try {
        return (JSON.parse(Buffer.concat(chunks).toString("utf8")) ?? {}) as Record<
          string,
          unknown
        >;
      } catch {
        return {};
      }
    };
    const deviceJson = (d: DeviceRecord) => ({
      device_sid: d.deviceSid,
      device_mid: d.deviceMid,
      online: deviceSocket !== null,
      created_at: d.createdAtSeconds,
      meta: d.meta,
    });

    if (req.method === "POST" && path === "/api/v1/remote/token") {
      const body = await readBody();
      const role = body.role;
      if (role !== "device" && role !== "terminal") {
        json(200, { code: 400, msg: "WRONG_PARAM", data: null });
        return;
      }
      // device 角色 token 只签给本机回环：远端冒充 device 拿不到入场券。
      if (role === "device" && !fromLoopback) {
        json(200, { code: 403, msg: "FORBIDDEN", data: null });
        return;
      }
      okEnvelope({ token: issueToken(role), expires_in: TOKEN_TTL_SECONDS });
      return;
    }
    if (req.method === "POST" && path === "/api/v1/remote/device") {
      const body = await readBody();
      const mid = typeof body.device_mid === "string" ? body.device_mid.trim() : "";
      if (!mid || !fromLoopback) {
        json(200, { code: 403, msg: "FORBIDDEN", data: null });
        return;
      }
      // sid 由 MID 确定性派生：桌面重启换端口后旧 QR/缓存 SID 仍指同一台设备。
      const sid = `local-${Buffer.from(mid).toString("hex").slice(0, 24)}`;
      device = {
        deviceSid: sid,
        deviceMid: mid,
        createdAtSeconds: device?.createdAtSeconds ?? Math.floor(Date.now() / 1000),
        meta: device?.meta ?? {},
      };
      okEnvelope(deviceJson(device));
      return;
    }
    if (req.method === "GET" && path === "/api/v1/remote/device") {
      okEnvelope(device ? [deviceJson(device)] : []);
      return;
    }
    if (req.method === "POST" && path === "/api/v1/remote/device/delete") {
      const body = await readBody();
      if (device && body.device_sid === device.deviceSid) device = null;
      okEnvelope(null);
      return;
    }
    if (req.method === "POST" && path === "/api/v1/remote/notification/events") {
      // 离线禁用官网推送：接受并空应答，避免桌面侧把网络错误冒泡到 UI。
      okEnvelope(null);
      return;
    }
    if (path.startsWith("/api/")) {
      json(404, { code: 404, msg: "not-found", data: null });
      return;
    }
    await serveStatic(path, res);
  }

  async function serveStatic(urlPath: string, res: import("node:http").ServerResponse) {
    const root = resolve(distDir);
    let decoded = "/";
    try {
      decoded = decodeURIComponent(urlPath);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    const withinRoot = (candidate: string) => {
      const rel = relative(root, candidate);
      return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    };
    // SPA 路由（/remote/v4 等无扩展名路径）回退 index.html；带扩展名的资源缺失直接 404，
    // 避免把 HTML 喂给 <script>/<link> 造成难排查的白屏。
    let target = join(root, decoded === "/" ? "index.html" : decoded);
    let isDir = false;
    try {
      isDir = (await stat(target)).isDirectory();
    } catch {
      /* fall through to SPA fallback */
    }
    if (!isDir && extname(target) === "" && existsSync(join(target, "index.html"))) isDir = true;
    if (isDir) target = join(target, "index.html");
    if (!withinRoot(target)) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      const realTarget = await realpath(target);
      if (!withinRoot(realTarget)) {
        res.writeHead(403);
        res.end();
        return;
      }
      const data = await readFile(realTarget);
      res.writeHead(200, {
        "Content-Type": MIME[extname(realTarget)] ?? "application/octet-stream",
      });
      res.end(data);
      return;
    } catch {
      if (extname(decoded) === "") {
        try {
          const index = await readFile(join(root, "index.html"));
          res.writeHead(200, { "Content-Type": MIME[".html"] });
          res.end(index);
          return;
        } catch {
          /* no SPA shell available */
        }
      }
      res.writeHead(404);
      res.end("Not Found");
    }
  }

  // --- WS：官方 relay 的 /api/v1/remote/ws2 仿真，挂同一 HTTP 端口的 upgrade ---
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname.replace(/\/+$/, "") !== WEB_REMOTE_CONTROL_RELAY_V2_WS_PATH) {
      socket.destroy();
      return;
    }
    const token = url.searchParams.get("token") ?? "";
    const grant = issuedTokens.get(token);
    issuedTokens.delete(token);
    if (!grant || grant.expiresAtMs < Date.now()) {
      // token 无效/已消费：先完成握手再发协议 error 帧，让两端按 AUTH_FAILED 语义处置。
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.send(JSON.stringify({ type: "error", code: "AUTH_FAILED" }));
        ws.close();
      });
      return;
    }
    const fromLoopback = isLoopbackAddress(req.socket.remoteAddress);
    wss.handleUpgrade(req, socket, head, (ws) => {
      const role = grant.role;
      if (role === "device" && !fromLoopback) {
        // 修复原因：relay 绑 0.0.0.0 后局域网任意主机若持有 device token 也能抢设备槽，
        // device 通道必须回环来源（token 侧已限回环签发，这里双保险）。
        ws.send(
          JSON.stringify({ type: "error", code: "AUTH_FAILED", message: "device-loopback-only" }),
        );
        ws.close();
        return;
      }
      ws.on("message", (raw: RawData) => {
        let message: WebRemoteControlRelayV2OutgoingMessage | null = null;
        try {
          message = parseWebRemoteControlRelayV2OutgoingMessage(JSON.parse(raw.toString()));
        } catch {
          return;
        }
        if (!message) return;
        if (message.type === "auth_init") {
          if (role === "device") {
            deviceSocket = ws;
            device = {
              deviceSid: message.device_sid,
              deviceMid: device?.deviceMid ?? "",
              createdAtSeconds: device?.createdAtSeconds ?? Math.floor(Date.now() / 1000),
              meta: message.meta ?? device?.meta ?? {},
            };
            sendJson(ws, {
              type: "auth_ack",
              device_sid: message.device_sid,
              pair_status: pairStatus(),
              ...(terminalSocket ? { terminal_sid: terminalSid } : {}),
              server_ts: Math.floor(Date.now() / 1000),
            });
          } else {
            if (!deviceSocket || message.device_sid !== device?.deviceSid) {
              ws.send(JSON.stringify({ type: "error", code: "DEVICE_OFFLINE" }));
              return;
            }
            if (terminalSocket && terminalSocket !== ws) {
              // 单手机策略：后来的终端被拒（保持旧会话，桌面 UI 不因新扫码被踢线）。
              ws.send(
                JSON.stringify({ type: "error", code: "KICKED", message: "session-conflict" }),
              );
              return;
            }
            terminalSocket = ws;
            terminalSid = `t-${randomBytes(8).toString("hex")}`;
            sendJson(ws, {
              type: "auth_ack",
              device_sid: message.device_sid,
              terminal_sid: terminalSid,
              pair_status: "matched",
              server_ts: Math.floor(Date.now() / 1000),
            });
            sendJson(deviceSocket, {
              type: "pair_status_ack",
              pair_status: "matched",
              terminal_sid: terminalSid,
              server_ts: Math.floor(Date.now() / 1000),
            });
          }
          return;
        }
        if (message.type === "pair_status_query") {
          sendJson(ws, {
            type: "pair_status_ack",
            pair_status: pairStatus(),
            ...(terminalSocket ? { terminal_sid: terminalSid } : {}),
            server_ts: Math.floor(Date.now() / 1000),
          });
          return;
        }
        if (message.type === "data") {
          relayData(ws, message.payload);
        }
      });
      ws.on("close", () => {
        if (ws === deviceSocket) deviceSocket = null;
        if (ws === terminalSocket) terminalSocket = null;
        broadcastPairStatus();
      });
      ws.on("error", () => {
        /* 单连接错误由 close 收口 */
      });
    });
  });

  await new Promise<void>((res, rej) => {
    httpServer.once("error", rej);
    httpServer.listen(options.port ?? 0, host, () => res());
  });
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : (options.port ?? 0);
  const lanIp = resolveLanIpv4();
  logger.info(`[web-remote-control] local V2 relay listening :${port} dist=${distDir}`);

  return {
    origin: `http://127.0.0.1:${port}`,
    relayWsUrl: `ws://127.0.0.1:${port}${WEB_REMOTE_CONTROL_RELAY_V2_WS_PATH}`,
    mobileUrl: `http://${lanIp}:${port}/remote/v4?lp2p=1`,
    port,
    lanIp,
    issueToken,
    async close() {
      for (const ws of [deviceSocket, terminalSocket]) {
        try {
          ws?.close();
        } catch {
          /* ignore */
        }
      }
      deviceSocket = null;
      terminalSocket = null;
      issuedTokens.clear();
      await new Promise<void>((res) => wss.close(() => res()));
      // fetch 的 keep-alive 连接会让 close() 永不回调；显式断开后再关服务。
      httpServer.closeAllConnections();
      await new Promise<void>((res) => httpServer.close(() => res()));
    },
  };
}
