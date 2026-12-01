/**
 * useOfflineOfficialApi —— 登录界面「允许连接官网 API」开关状态
 *
 * 生效态由 Main 裁决（env 显式 > 设置 > 默认关）；写入经 Main 持久化后重启应用，
 * 成功后进程退出，不需要本地乐观更新。规则见 specs/offline-mode.md 规则 7。
 */
import { useCallback, useEffect, useState } from "react";
import type { OfflineOfficialApiState } from "@zcode/shared";
import { logger } from "../logger.js";
import { usePlatform } from "./usePlatform.js";

const HIDDEN_STATE: OfflineOfficialApiState = {
  offline: false,
  allowed: false,
  envLocked: false,
};

export function useOfflineOfficialApi(active: boolean) {
  const platform = usePlatform();
  const [state, setState] = useState<OfflineOfficialApiState>(HIDDEN_STATE);
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    if (!active || !platform.getOfflineOfficialApiState) {
      return;
    }
    let cancelled = false;
    platform
      .getOfflineOfficialApiState()
      .then((next) => {
        if (!cancelled) {
          setState(next);
        }
      })
      .catch((error) => {
        logger.warn("[useOfflineOfficialApi] 读取开关生效态失败:", error);
      });
    return () => {
      cancelled = true;
    };
  }, [active, platform]);

  const setAllowed = useCallback(
    async (enabled: boolean) => {
      if (!platform.setOfflineOfficialApiAllowed || switching) {
        return;
      }
      setSwitching(true);
      try {
        await platform.setOfflineOfficialApiAllowed(enabled);
      } catch (error) {
        // 写盘失败时 Main 不会重启；恢复可操作态，开关保持原生效值。
        logger.warn("[useOfflineOfficialApi] 写入开关失败:", error);
        setSwitching(false);
      }
    },
    [platform, switching],
  );

  return { ...state, switching, setAllowed };
}
