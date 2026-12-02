import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  startLocalRelayServer,
  type LocalRelayServerHandle,
} from "../src/main/web-remote-relay-local/index.js";

const servers: LocalRelayServerHandle[] = [];
let distDir = "";

async function start(overrides: { port?: number } = {}): Promise<LocalRelayServerHandle> {
  const server = await startLocalRelayServer({ port: 0, webRemoteDistDir: distDir, ...overrides });
  servers.push(server);
  return server;
}

async function postJson(url: string, body: unknown, jwt = "test"): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

interface BufferedSocket {
  socket: WebSocket;
  frames: any[];
  waiters: ((frame: any) => void)[];
}

function connect(wsUrl: string): Promise<BufferedSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const buffered: BufferedSocket = { socket, frames: [], waiters: [] };
    // 帧从连接建立即入队：坏 token 场景服务端在 open 同窗就 send+close，晚挂监听会丢帧。
    socket.on("message", (data) => {
      const frame = JSON.parse((data as Buffer).toString());
      const waiter = buffered.waiters.shift();
      if (waiter) waiter(frame);
      else buffered.frames.push(frame);
    });
    socket.once("open", () => resolve(buffered));
    socket.once("error", () => resolve(buffered));
  });
}

async function nextFrame(target: BufferedSocket): Promise<any> {
  const queued = target.frames.shift();
  if (queued) return queued;
  return new Promise((resolve) => target.waiters.push(resolve));
}

async function waitFrame(target: BufferedSocket, type: string): Promise<any> {
  for (;;) {
    const frame = await nextFrame(target);
    if (frame?.type === type) return frame;
  }
}

async function eventually<T>(
  make: () => Promise<T>,
  done: (value: T) => boolean,
  attempts = 40,
): Promise<T> {
  let last: T | undefined;
  for (let i = 0; i < attempts; i++) {
    last = await make();
    if (done(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  return last!;
}

beforeAll(async () => {
  distDir = await mkdtemp(join(tmpdir(), "local-relay-dist-"));
  await mkdir(join(distDir, "remote"), { recursive: true });
  await writeFile(join(distDir, "index.html"), "<html>shell</html>");
});

afterAll(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await rm(distDir, { recursive: true, force: true });
});

describe("localRelayServer V2 仿真", () => {
  it("token 一次性：二次使用被 AUTH_FAILED 拒绝", async () => {
    const server = await start();
    const { data } = await postJson(`${server.origin}/api/v1/remote/token`, { role: "terminal" });
    expect(data.token).toMatch(/^[A-Za-z0-9_-]{21}[AQgw]$/);
    // 首次 upgrade 即消费 token（正常放行，等待 auth_init）；关闭后重连必须 AUTH_FAILED。
    const first = await connect(`${server.relayWsUrl}?token=${data.token}&mid=m1`);
    first.socket.close();
    await new Promise((r) => setTimeout(r, 50));
    const second = await connect(`${server.relayWsUrl}?token=${data.token}&mid=m1`);
    expect((await nextFrame(second)).code).toBe("AUTH_FAILED");
    second.socket.close();
  });

  it("设备注册→握手→手机配对→data 透传全链路", async () => {
    const server = await start();
    const registered = await postJson(`${server.origin}/api/v1/remote/device`, {
      device_mid: "mid-alpha",
    });
    expect(registered.code).toBe(0);
    expect(registered.data.online).toBe(false);
    const deviceSid = registered.data.device_sid as string;

    const deviceToken = (await postJson(`${server.origin}/api/v1/remote/token`, { role: "device" }))
      .data.token;
    const device = await connect(`${server.relayWsUrl}?token=${deviceToken}&mid=mid-alpha`);
    device.socket.send(
      JSON.stringify({
        type: "auth_init",
        device_sid: deviceSid,
        meta: { name: "Desktop-A" },
        client_ts: Math.floor(Date.now() / 1000),
      }),
    );
    const deviceAck = await nextFrame(device);
    expect(deviceAck.type).toBe("auth_ack");
    expect(deviceAck.pair_status).toBe("waiting");

    const list = await fetch(`${server.origin}/api/v1/remote/device`).then((r) => r.json());
    expect(list.data[0].online).toBe(true);
    expect(list.data[0].meta.name).toBe("Desktop-A");

    const terminalToken = (
      await postJson(`${server.origin}/api/v1/remote/token`, { role: "terminal" })
    ).data.token;
    const terminal = await connect(`${server.relayWsUrl}?token=${terminalToken}&mid=t-mid`);
    terminal.socket.send(
      JSON.stringify({
        type: "auth_init",
        device_sid: deviceSid,
        meta: { platform: "web", name: "mobile-browser" },
      }),
    );
    const terminalAck = await nextFrame(terminal);
    expect(terminalAck.pair_status).toBe("matched");
    expect(terminalAck.terminal_sid).toBeTruthy();
    const deviceMatched = await waitFrame(device, "pair_status_ack");
    expect(deviceMatched.pair_status).toBe("matched");

    // 双向透传：payload 原样、外层重封装为服务端帧（禁止携带 client_ts）。
    device.socket.send(
      JSON.stringify({ type: "data", payload: { zcode_type: "ping" }, client_ts: 1 }),
    );
    const forward = await nextFrame(terminal);
    expect(forward).toMatchObject({ type: "data", payload: { zcode_type: "ping" } });
    expect(forward.client_ts).toBeUndefined();
    terminal.socket.send(JSON.stringify({ type: "data", payload: { zcode_type: "pong" } }));
    expect(await waitFrame(device, "data")).toMatchObject({ payload: { zcode_type: "pong" } });

    // 心跳查询按当前配对态应答。
    device.socket.send(JSON.stringify({ type: "pair_status_query" }));
    expect((await nextFrame(device)).pair_status).toBe("matched");

    // 终端断开 → 设备收到 waiting 回退。
    terminal.socket.close();
    const back = await waitFrame(device, "pair_status_ack");
    expect(back.pair_status).toBe("waiting");
    device.socket.close();
  });

  it("第二台终端被拒（旧会话不被顶替）；错 sid 得 DEVICE_OFFLINE", async () => {
    const server = await start();
    await postJson(`${server.origin}/api/v1/remote/device`, { device_mid: "mid-beta" });
    const dt = (await postJson(`${server.origin}/api/v1/remote/token`, { role: "device" })).data
      .token;
    const device = await connect(`${server.relayWsUrl}?token=${dt}`);
    device.socket.send(JSON.stringify({ type: "auth_init", device_sid: "local-6d69642d62657461" }));
    const ack = await nextFrame(device);
    const sid = ack.device_sid;

    const t1 = await connect(
      `${server.relayWsUrl}?token=${(await postJson(`${server.origin}/api/v1/remote/token`, { role: "terminal" })).data.token}`,
    );
    t1.socket.send(JSON.stringify({ type: "auth_init", device_sid: sid }));
    expect((await nextFrame(t1)).pair_status).toBe("matched");

    const t2 = await connect(
      `${server.relayWsUrl}?token=${(await postJson(`${server.origin}/api/v1/remote/token`, { role: "terminal" })).data.token}`,
    );
    t2.socket.send(JSON.stringify({ type: "auth_init", device_sid: sid }));
    expect((await nextFrame(t2)).code).toBe("KICKED");
    t2.socket.close();

    const t3 = await connect(
      `${server.relayWsUrl}?token=${(await postJson(`${server.origin}/api/v1/remote/token`, { role: "terminal" })).data.token}`,
    );
    t3.socket.send(JSON.stringify({ type: "auth_init", device_sid: "local-wrong-sid" }));
    expect((await nextFrame(t3)).code).toBe("DEVICE_OFFLINE");
    t3.socket.close();
    t1.socket.close();
    device.socket.close();
  });

  it("device 角色 token 只签给回环；非 /ws2 路径 upgrade 直接销毁", async () => {
    const server = await start();
    // 本机测试即回环；验证非法 body 与非协议路径的行为面。
    const bad = await postJson(`${server.origin}/api/v1/remote/token`, { role: "attacker" });
    expect(bad.code).not.toBe(0);
    const probe = new WebSocket(`${server.origin.replace("http", "ws")}/other/path`);
    await expect(
      new Promise((_res, rej) => {
        probe.once("error", rej);
        probe.once("close", () => rej(new Error("destroyed")));
      }),
    ).rejects.toThrow();
  });

  it("HTTP：SPA 路由回退 index.html、静态资源与目录穿越 403/404、未知 API 404、通知桩", async () => {
    const server = await start();
    const spa = await fetch(`${server.origin}/remote/v4?lp2p=1`);
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("shell");
    const missingAsset = await fetch(`${server.origin}/assets/nope.js`);
    expect(missingAsset.status).toBe(404);
    // 编码点路径绕过 URL 规格化直达服务端：join+resolve 后逃逸 dist，必须 403/404。
    const traversal = await fetch(`${server.origin}/..%2f..%2fetc%2fpasswd`);
    expect([403, 404]).toContain(traversal.status);
    // 客户端规格化后为 /etc/passwd（无扩展名）→ 命中 SPA 回退属正确行为；
    // 安全断言是响应内容绝不能是盘外文件。
    const normalized = await fetch(`${server.origin}/../../etc/passwd`);
    expect(await normalized.text()).not.toContain("root:");
    const unknownApi = await fetch(`${server.origin}/api/v1/remote/unknown`);
    expect(unknownApi.status).toBe(404);
    const notify = await postJson(`${server.origin}/api/v1/remote/notification/events`, {
      events: [],
    });
    expect(notify.code).toBe(0);
  });

  it("重复注册同 MID 幂等返回同一 sid；delete 后列表为空", async () => {
    const server = await start();
    const a = await postJson(`${server.origin}/api/v1/remote/device`, { device_mid: "mid-gamma" });
    const b = await postJson(`${server.origin}/api/v1/remote/device`, { device_mid: "mid-gamma" });
    expect(a.data.device_sid).toBe(b.data.device_sid);
    const del = await postJson(`${server.origin}/api/v1/remote/device/delete`, {
      device_sid: a.data.device_sid,
    });
    expect(del.code).toBe(0);
    const list = await fetch(`${server.origin}/api/v1/remote/device`).then((r) => r.json());
    expect(list.data).toEqual([]);
  });
});
