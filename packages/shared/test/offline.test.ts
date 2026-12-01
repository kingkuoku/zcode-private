import { describe, expect, it } from "vitest";
import {
  isOfflineMode,
  isOfflineOfficialApiAllowed,
  resolveOfflineOfficialApiBootstrap,
  shouldBlockOfflineRequest,
  ZCODE_OFFLINE_ALLOW_HOSTS_ENV,
  ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV,
  ZCODE_OFFLINE_ENV,
} from "../src/offline.js";
import {
  buildZCodeEndpointUrls,
  normalizeZCodeEndpointOrigin,
  OFFLINE_LOCAL_ORIGIN,
  resolveBigModelApiOrigin,
  resolveWebRemoteControlRelayWsUrl,
} from "../src/zcodeEndpoint.js";

const noEnv = {} as NodeJS.ProcessEnv;

describe("offline request blocking (default-deny)", () => {
  it("blocks every official-cloud subdomain, known or new", () => {
    for (const url of [
      "https://zcode.z.ai/api/v1",
      "https://api.z.ai/v1/models",
      "https://chat.z.ai/home",
      "https://cdn-zcode.z.ai/zcode/official-plugin/assets/x.png",
      "https://zcode-test.z.ai/ws",
      "wss://relay.zcode.z.ai/ws",
      "https://cdn.codegeex.cn/zcode/electron/releases",
      "https://www.z.ai",
    ]) {
      expect(shouldBlockOfflineRequest(url, noEnv)).toBe(true);
    }
  });

  it("blocks all other external hosts by default (telemetry, github, marketplaces)", () => {
    for (const url of [
      "https://github.com/zai-org/ZCode/releases",
      "https://arms-retcode.aliyuncs.com/r.png",
      "https://otel.example.internal/v1/traces",
      "https://random-third-party.com/api",
    ]) {
      expect(shouldBlockOfflineRequest(url, noEnv)).toBe(true);
    }
  });

  it("allows localhost, private ranges and mDNS for local P2P and local models", () => {
    for (const url of [
      "http://127.0.0.1:9",
      "http://localhost:3000/remote/v4",
      "ws://127.0.0.1:41234",
      "http://192.168.1.20:41234",
      "http://10.0.0.5:8080",
      "http://172.20.0.3:11434/v1",
      "http://zcode-box.local:3000",
    ]) {
      expect(shouldBlockOfflineRequest(url, noEnv)).toBe(false);
    }
  });

  it("allows built-in subscription-model provider domains", () => {
    for (const url of [
      "https://open.bigmodel.cn/api/paas/v4/chat/completions",
      "https://bigmodel.cn",
    ]) {
      expect(shouldBlockOfflineRequest(url, noEnv)).toBe(false);
    }
  });

  it("allows user-declared third-party model hosts via env allowlist", () => {
    const env = { [ZCODE_OFFLINE_ALLOW_HOSTS_ENV]: "openrouter.ai,.internal-model.corp" };
    expect(shouldBlockOfflineRequest("https://openrouter.ai/api/v1/models", env)).toBe(false);
    expect(shouldBlockOfflineRequest("https://a.b.internal-model.corp/v1", env)).toBe(false);
    expect(shouldBlockOfflineRequest("https://evil-openrouter.ai/x", env)).toBe(true);
  });

  it("keeps official domains blocked even if mistakenly allowlisted", () => {
    const env = { [ZCODE_OFFLINE_ALLOW_HOSTS_ENV]: "zcode.z.ai,z.ai" };
    expect(shouldBlockOfflineRequest("https://zcode.z.ai/api/v1", env)).toBe(true);
  });

  it("ignores non-network schemes and unparseable URLs", () => {
    expect(shouldBlockOfflineRequest("file:///home/ku/index.html", noEnv)).toBe(false);
    expect(shouldBlockOfflineRequest("data:text/html,hi", noEnv)).toBe(false);
    expect(shouldBlockOfflineRequest("not a url", noEnv)).toBe(false);
    expect(shouldBlockOfflineRequest(undefined, noEnv)).toBe(false);
  });

  it("keeps the bootstrap copy in zcodeEndpoint consistent with the policy owner", () => {
    // zcodeEndpoint 因 Vite bootstrap 不能运行时 import offline.ts，内置了一份开关判定；
    // 该测试防止两份实现的开关语义漂移。
    process.env[ZCODE_OFFLINE_ENV] = "1";
    try {
      expect(isOfflineMode()).toBe(true);
      expect(normalizeZCodeEndpointOrigin("https://zcode.z.ai")).toBe(OFFLINE_LOCAL_ORIGIN);
      process.env[ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV] = "1";
      try {
        expect(isOfflineOfficialApiAllowed()).toBe(true);
        expect(normalizeZCodeEndpointOrigin("https://zcode.z.ai")).toBe("https://zcode.z.ai");
      } finally {
        delete process.env[ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV];
      }
      expect(isOfflineOfficialApiAllowed()).toBe(false);
      expect(normalizeZCodeEndpointOrigin("https://zcode.z.ai")).toBe(OFFLINE_LOCAL_ORIGIN);
    } finally {
      delete process.env[ZCODE_OFFLINE_ENV];
    }
    expect(isOfflineMode()).toBe(false);
  });
});

describe("offline official-API restore switch", () => {
  const switchOn = { [ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV]: "1" } as NodeJS.ProcessEnv;

  it("allows official domains only when the switch is on", () => {
    for (const url of [
      "https://zcode.z.ai/cn/rewards?embedded=app",
      "https://api.z.ai/api/auth/z/login",
      "https://chat.z.ai/api/oauth/authorize",
      "https://cdn.codegeex.cn/zcode/electron/releases",
    ]) {
      expect(shouldBlockOfflineRequest(url, switchOn)).toBe(false);
      expect(shouldBlockOfflineRequest(url, noEnv)).toBe(true);
    }
  });

  it("keeps default-deny for non-official external hosts even with the switch on", () => {
    for (const url of [
      "https://github.com/zai-org/ZCode/releases",
      "https://arms-retcode.aliyuncs.com/r.png",
      "https://random-third-party.com/api",
    ]) {
      expect(shouldBlockOfflineRequest(url, switchOn)).toBe(true);
    }
    expect(shouldBlockOfflineRequest("https://open.bigmodel.cn/api/paas/v4", switchOn)).toBe(false);
    expect(shouldBlockOfflineRequest("http://192.168.1.20:41234", switchOn)).toBe(false);
  });

  it("parses flag values like the offline flag and ignores invalid ones", () => {
    for (const value of ["1", "true", "YES", " on "]) {
      expect(isOfflineOfficialApiAllowed({ [ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV]: value })).toBe(
        true,
      );
    }
    for (const value of ["0", "false", "", "maybe"]) {
      expect(isOfflineOfficialApiAllowed({ [ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV]: value })).toBe(
        false,
      );
    }
    expect(isOfflineOfficialApiAllowed(noEnv)).toBe(false);
  });
});

describe("offline official-API GUI switch bootstrap", () => {
  it("injects the stored setting when launch env is absent", () => {
    expect(resolveOfflineOfficialApiBootstrap({ stored: true, env: noEnv })).toEqual({
      envValue: "1",
      envLocked: false,
    });
    expect(resolveOfflineOfficialApiBootstrap({ stored: false, env: noEnv })).toEqual({
      envValue: "0",
      envLocked: false,
    });
  });

  it("leaves env untouched when the user never toggled the GUI switch", () => {
    expect(resolveOfflineOfficialApiBootstrap({ stored: undefined, env: noEnv })).toEqual({
      envValue: undefined,
      envLocked: false,
    });
  });

  it("keeps explicit launch env authoritative and locks the GUI", () => {
    for (const value of ["1", "0", "true", "false"]) {
      const env = { [ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV]: value } as NodeJS.ProcessEnv;
      expect(resolveOfflineOfficialApiBootstrap({ stored: true, env })).toEqual({
        envValue: undefined,
        envLocked: true,
      });
      expect(resolveOfflineOfficialApiBootstrap({ stored: undefined, env })).toEqual({
        envValue: undefined,
        envLocked: true,
      });
    }
  });

  it("treats empty or whitespace env as unset so the GUI stays usable", () => {
    for (const value of ["", "   "]) {
      const env = { [ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV]: value } as NodeJS.ProcessEnv;
      expect(resolveOfflineOfficialApiBootstrap({ stored: true, env })).toEqual({
        envValue: "1",
        envLocked: false,
      });
    }
  });
});

describe("offline endpoint resolution", () => {
  it("keeps bigmodel and custom non-official origins usable in strict offline mode", () => {
    // 修复守护：离线占位回退只针对官网域；订阅模型 bigmodel 与本地/自定义 endpoint 保留原值。
    process.env[ZCODE_OFFLINE_ENV] = "1";
    try {
      expect(resolveBigModelApiOrigin({})).toBe("https://bigmodel.cn");
      expect(normalizeZCodeEndpointOrigin("http://192.168.1.20:11434")).toBe(
        "http://192.168.1.20:11434",
      );
      expect(normalizeZCodeEndpointOrigin("https://api.z.ai")).toBe(OFFLINE_LOCAL_ORIGIN);
      expect(normalizeZCodeEndpointOrigin("https://sub.codegeex.cn")).toBe(OFFLINE_LOCAL_ORIGIN);
    } finally {
      delete process.env[ZCODE_OFFLINE_ENV];
    }
  });

  it("restores official endpoints with the switch on but keeps the relay local", () => {
    process.env[ZCODE_OFFLINE_ENV] = "1";
    process.env[ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV] = "1";
    try {
      const urls = buildZCodeEndpointUrls("https://zcode.z.ai", { appVersion: "3.15.1" });
      expect(urls.origin).toBe("https://zcode.z.ai");
      expect(urls.apiBaseUrl).toBe("https://zcode.z.ai/api/v1");
      expect(urls.zcodePlanAnthropicBaseUrl).toBe("https://zcode.z.ai/api/v1/zcode-plan/anthropic");
      // 开关不恢复官网 relay 中继：离线远控仍走本地 P2P/WebRTC。
      expect(urls.relayWsUrl).toBe("local://p2p");
      expect(resolveWebRemoteControlRelayWsUrl()).toBe("local://p2p");
    } finally {
      delete process.env[ZCODE_OFFLINE_ENV];
      delete process.env[ZCODE_OFFLINE_ALLOW_OFFICIAL_API_ENV];
    }
  });

  it("keeps strict offline placeholder endpoints when the switch is off", () => {
    process.env[ZCODE_OFFLINE_ENV] = "1";
    try {
      const urls = buildZCodeEndpointUrls("https://zcode.z.ai");
      expect(urls.origin).toBe(OFFLINE_LOCAL_ORIGIN);
      expect(urls.relayWsUrl).toBe("local://p2p");
    } finally {
      delete process.env[ZCODE_OFFLINE_ENV];
    }
  });
});
