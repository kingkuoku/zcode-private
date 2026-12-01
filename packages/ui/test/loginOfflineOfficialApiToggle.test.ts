// @vitest-environment jsdom

/**
 * 登录界面「允许连接官网 API」开关交互（specs/offline-mode.md 规则 7）
 *
 * 守护：仅离线显示；env 锁定时只读；拨动必须先经确认对话框，取消不写盘；
 * 登录失败态也能看到开关（否则用户失败后找不到开启入口）。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const offlineState = vi.hoisted(() => ({
  offline: true,
  allowed: false,
  envLocked: false,
  switching: false,
  setAllowed: vi.fn(),
}));

const confirmDialog = vi.hoisted(() => vi.fn());

const oauthState = vi.hoisted(() => ({
  status: "idle" as "idle" | "waiting" | "error",
  error: null as string | null,
}));

vi.mock("@/hooks/usePlatform.js", () => ({
  usePlatform: () => ({ executeDesktopCommand: vi.fn().mockResolvedValue(undefined) }),
}));

vi.mock("@/hooks/useOAuth.js", () => ({
  useOAuth: () => ({
    startLogin: vi.fn(),
    cancel: vi.fn(),
    reset: vi.fn(),
    status: oauthState.status,
    error: oauthState.error,
    providers: [],
    activeProvider: null,
    loadingProviders: false,
    pendingProvider: null,
    refreshProviders: vi.fn(),
  }),
}));

vi.mock("@/hooks/useConfirmDialog.js", () => ({
  useConfirmDialog: () => confirmDialog,
}));

vi.mock("@/hooks/useOfflineOfficialApi.js", () => ({
  useOfflineOfficialApi: () => offlineState,
}));

vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({
    intl: {
      formatMessage: ({ id }: { id: string }) => id,
    },
  }),
}));

vi.mock("@/store/StoreProvider.js", () => ({
  useZCodeStore: (selector: (state: unknown) => unknown) =>
    selector({
      user: null,
      oauthError: null,
      setOAuthError: vi.fn(),
      oauthSuccessSeq: 0,
      lastOAuthSuccessProvider: null,
      loginEntryRequest: null,
      loginEntryAttempt: null,
      clearLoginEntryRequest: vi.fn(),
      markLoginEntryAttemptStatus: vi.fn(),
    }),
}));

async function renderWelcomeScreen() {
  const { WelcomeScreen } = await import("@/WelcomeScreen.js");
  return render(createElement(WelcomeScreen, { onComplete: vi.fn() }));
}

describe("登录界面官网 API 开关", () => {
  beforeEach(() => {
    offlineState.offline = true;
    offlineState.allowed = false;
    offlineState.envLocked = false;
    offlineState.switching = false;
    offlineState.setAllowed.mockClear();
    offlineState.setAllowed.mockResolvedValue(undefined);
    confirmDialog.mockReset();
    confirmDialog.mockResolvedValue(true);
    oauthState.status = "idle";
    oauthState.error = null;
  });

  afterEach(() => {
    cleanup();
  });

  it("在线模式不渲染开关", async () => {
    offlineState.offline = false;
    await renderWelcomeScreen();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("离线模式渲染开关与说明文案", async () => {
    await renderWelcomeScreen();
    const toggle = screen.getByRole("switch");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("login.offline.officialApi.description")).toBeTruthy();
  });

  it("env 锁定时开关禁用并提示启动环境变量控制", async () => {
    offlineState.envLocked = true;
    offlineState.allowed = true;
    await renderWelcomeScreen();
    const toggle = screen.getByRole("switch");
    expect(toggle.hasAttribute("disabled")).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("login.offline.officialApi.envLocked")).toBeTruthy();
  });

  it("登录失败态仍渲染开关，便于直接开启后重试", async () => {
    oauthState.status = "error";
    oauthState.error = "登录失败，请重试";
    await renderWelcomeScreen();
    expect(screen.getByRole("switch")).toBeTruthy();
  });

  it("取消确认对话框不写盘", async () => {
    confirmDialog.mockResolvedValue(false);
    await renderWelcomeScreen();
    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(confirmDialog).toHaveBeenCalledTimes(1));
    expect(offlineState.setAllowed).not.toHaveBeenCalled();
  });

  it("确认后按拨动方向写入并重启", async () => {
    await renderWelcomeScreen();
    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(offlineState.setAllowed).toHaveBeenCalledWith(true));
    expect(confirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "login.offline.officialApi.confirmTitle",
        description: "login.offline.officialApi.confirmEnableDescription",
      }),
    );
  });

  it("关闭方向使用关闭确认文案", async () => {
    offlineState.allowed = true;
    await renderWelcomeScreen();
    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(offlineState.setAllowed).toHaveBeenCalledWith(false));
    expect(confirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "login.offline.officialApi.confirmDisableDescription",
      }),
    );
  });
});
