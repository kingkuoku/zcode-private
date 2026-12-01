# 离线模式（Offline Mode）

## 目标

离线模式下彻底切断 ZCode 对官网（Z.ai / 智谱云基础设施）及一切外部服务的连接，仅保留本地能力和订阅模型 provider 出网。

## 产品规则（默认全拒）

1. **官网域永远拦截**：`*.z.ai`、`*.codegeex.cn` 全子域（含未来新增子域），即使出现在白名单也拦截。
2. **放行（仅这些）**：
   - localhost / 回环 / 私有网段 / `.local`（本地 P2P 远控、本地静态资源、本地模型如 ollama）。
   - 订阅模型 provider 域：内置 `bigmodel.cn`（含 `open.bigmodel.cn`），可经 `ZCODE_OFFLINE_ALLOW_HOSTS`（逗号分隔主机或 `.前缀域`）追加自定义第三方模型域。
3. **其余全部 http/https/ws/wss 出网请求一律取消**（遥测、更新 feed、GitHub、插件市场 CDN、内置浏览器浏览外部站点等）。`file:`/`data:` 等非网络 scheme 不经 webRequest，不受影响。
4. 生效条件：运行时 `ZCODE_OFFLINE=1` 优先；显式 `ZCODE_OFFLINE=0` 退出；未显式设置时，`ZCODE_OFFLINE_BUILD=1` 构建的包默认离线。
5. 离线时功能降级：**官网域** endpoint 解析回退本地占位 origin（快速失败；bigmodel 与自定义非官网 endpoint 保留原值）、CDN 下载禁用、自动更新禁用、ARMS/数仓遥测/OTLP 全部禁用、手机远控改走本地 P2P relay 或 WebRTC 直连。
6. **独立开关 `ZCODE_OFFLINE_ALLOW_OFFICIAL_API`**（1/true/yes/on，仅离线模式下有意义）：
   - 打开后放行官网根域（`*.z.ai`、`*.codegeex.cn`）的网络请求，endpoint 解析恢复真实官网地址，用于账号登录、领取活动额度、z.ai 订阅模型调用。
   - **不恢复**：ARMS/数仓/OTLP 遥测（运行时闸门仍按 `isOfflineMode()` 关闭）、CDN 下载、自动更新、官网 relay 中继（手机远控仍走本地 P2P/WebRTC）。
   - 其余非官网外部域仍默认全拒；`ZCODE_OFFLINE_ALLOW_HOSTS` 语义不变。
   - 在线模式（`ZCODE_OFFLINE=0`）下该开关无作用。
   - 边界：模型 API 调用本身会把代码与 prompt 发送到官网服务器，这是使用云端订阅模型的前提，不在"切遥测"的承诺范围内。
7. **登录界面 GUI 开关**（桌面端，仅离线模式显示）：
   - 登录面板提供「允许连接官网 API」Switch，语义与规则 6 的开关完全一致（登录/领额度/订阅模型；遥测、CDN、自动更新、官网 relay 不恢复）。
   - 持久化：设置文件 `offlineAllowOfficialApi?: boolean`（main 经 `mainSettingService` 写入，唯一事实源）。**切换后重启应用生效**：与 endpoint 切换同路径（`prepareAppQuit → app.relaunch → app.quit`）。不做运行时热更新——Host 的 endpoint env 在 fork 时烘焙（`applySelectedZCodeEnvLinks`），没有 Host env 热更新通道；登录界面是重启的自然时机。
   - 启动注入：Main `app.whenReady` 读到 bootstrapSettings 后、网络策略与 Host fork 前，若启动 env 未显式设置 `ZCODE_OFFLINE_ALLOW_OFFICIAL_API`，按设置值写入 `process.env`（"1"/"0"）；设置缺失则不写（默认关）。
   - env 优先：启动 env 显式设置（非空）时保持 env 值，GUI 显示当前生效态但 Switch 禁用并提示「由启动环境变量控制」（`envLocked`）。
   - 切换必须经全局确认对话框明示「需要重启」；确认前不写盘。
   - Web/手机远控端不实现该平台方法，开关不显示。

## 状态所有者与事件顺序

```
owner: @zcode/shared offline.ts —— 唯一的离线策略判定（isOfflineMode / shouldBlockOfflineRequest / 域清单）

Main 启动
  └─ app.whenReady → applyDesktopChromiumNetworkPolicies
       └─ isOfflineMode()? ──是→ installOfflineWebRequestBlocking(sessions...)
            ├─ 对 defaultSession / embedded-browser / coding-plan / rewards 立即安装
            └─ app.on("session-created") 覆盖之后动态创建的分区
                 └─ observeBeforeRequest.updateSource 注册共用 listener
                      （阻断判定优先 → 观测者分发；卸载阻断时恢复观测者过滤）
Agent/Host（Node 侧，不经 Chromium）
  └─ 出网 URL 一律经 buildZCodeEndpointUrls / normalizeZCodeEndpointOrigin
       └─ 离线且未开 ZCODE_OFFLINE_ALLOW_OFFICIAL_API → 官网域回退 OFFLINE_LOCAL_ORIGIN(127.0.0.1:9)，
          relay 恒为本地标记（只要离线）；bigmodel/自定义非官网域保留原值
遥测
  ├─ ARMS: enable = endpoint 非空 && !isOfflineMode()
  ├─ 数仓事件上报: isOfflineMode() → 直接跳过发送
  └─ Agent OTLP env: isOfflineMode() → 从子进程环境剔除

GUI 开关（规则 7）
  owner: settings.json offlineAllowOfficialApi —— Main 独占写入；env 注入只在启动时发生一次
  用户拨动 Switch（LoginPanel，仅离线显示）
    → 全局确认对话框（明示重启）──取消→ 结束，不写盘
    → IPC SetOfflineOfficialApiAllowed(enabled)
    → Main: mainSettingService.update → prepareAppQuit → app.relaunch → app.quit
  下次启动
    Main whenReady: bootstrapSettings = await mainSettingService.get()
      → resolveOfflineOfficialApiBootstrap({ stored, env })
           ├─ env 显式非空 → 保持 env，envLocked=true
           └─ 否则 → process.env[ZCODE_OFFLINE_ALLOW_OFFICIAL_API] = stored ? "1" : "0"（缺失不写）
      → 之后既有链路原样生效：webRequest 逐请求读 env；buildHostProcessEnv 复制 process.env
        并按开关注入真实/占位 endpoint；Host/Agent 继承
  查询：IPC GetOfflineOfficialApiState → { offline: isOfflineMode(), allowed: 生效值, envLocked }
```

## 已知边界

- Electron webRequest 只覆盖 Chromium 侧流量；Agent 子进程的 Node 出网靠共享 endpoint 解析收敛，绕过工具类的硬编码 URL 不在拦截面内（新增出网点必须走 `@zcode/shared` endpoint 解析）。
- 本地 P2P relay 绑定局域网属独立安全议题，不在本 spec 范围。
- v4.0.0 变基说明：上游 v4 重构远控架构（web-remote-relay/V2 协议 + JWT 注册）后，v3 代本地 P2P relay/WebRTC 实现未随变基入主，移植另立任务。期间离线模式 `relayWsUrl` 仍恒为 `local://p2p` 占位（不回连官网中继），但手机远控在占位地址上连接失败——这是有意的功能缺口，不是策略泄漏。
- relaunch 不得传播 bootstrap 注入的开关 env：`relaunchDesktopApp()` 在拉起子进程前把 `ZCODE_OFFLINE_ALLOW_OFFICIAL_API` 还原为真实启动值（启动未显式设置则删除、显式设置则保留），否则子进程会把注入值误判为"用户显式启动 env"而永久 `envLocked` 禁用 GUI 开关。
- AppImage 形态的重启必须经 `relaunchDesktopApp()`，且**不能用 `app.relaunch()`**：它经 Chromium `base::LaunchApp` 给子进程置 `PR_SET_NO_NEW_PRIVS=1`，而 AppImage 依赖 setuid 的 `fusermount` 做 FUSE 挂载，`no_new_privs` 阻止提权 → 重启实例 "Cannot mount AppImage" 在 Electron 启动前秒退（实测：主进程 `NoNewPrivs=0`、relaunch 子进程 `=1`、无挂载目录、无同步 crash-capture 日志）。`relaunchDesktopApp()` 对 AppImage 改用 Node `child_process.spawn(APPIMAGE, …, {detached})`（普通 fork/exec 继承主进程 `NoNewPrivs=0`，fusermount 可正常挂载），并在拉起前 `releaseSingleInstanceLock()` 避免新实例抢锁时旧实例仍持有；非 AppImage 形态保持 `app.relaunch()`。同时 AppImage 的 `process.execPath` 在临时挂载点内、退出即卸载，重启目标必须指回 `APPIMAGE` 本体路径。

## 验收场景

1. `ZCODE_OFFLINE=1` 启动桌面：渲染进程请求 `https://zcode.z.ai/*`、`https://any.z.ai/*`、`https://cdn.codegeex.cn/*`、`https://example.com/*` 均被 cancel；`http://127.0.0.1:*`、`http://<lan-ip>:*`、`https://open.bigmodel.cn/*` 放行。
2. `ZCODE_OFFLINE=1 ZCODE_OFFLINE_ALLOW_HOSTS=openrouter.ai`：`https://openrouter.ai/*` 放行。
3. 离线包未显式设置 ZCODE_OFFLINE 时默认离线；`ZCODE_OFFLINE=0` 覆盖回在线。
4. 未启动资源管理器网络采集、或采集已停止后，阻断仍对全部 session 生效（不依赖观测者订阅）。
5. 内置浏览器、coding-plan、rewards 分区与之后动态创建的分区同样被拦截。
6. 离线时 ARMS 不初始化、数仓上报跳过、更新器不启动、remoteCdn 返回空列表。
7. `ZCODE_OFFLINE=1 ZCODE_OFFLINE_ALLOW_OFFICIAL_API=1`：`https://zcode.z.ai/*`、`https://api.z.ai/*`、`https://cdn.codegeex.cn/*` 放行，endpoint 解析返回真实官网地址；`https://github.com/*`、遥测域仍被 cancel；ARMS/数仓/OTLP 仍禁用；relay 仍为 `local://p2p`。
8. 严格离线（开关关）时 bigmodel endpoint 保留 `https://bigmodel.cn`，不被占位回退误伤；官网域仍回退 `OFFLINE_LOCAL_ORIGIN`。
9. 离线包登录界面显示官网 API Switch（默认关）；拨开 → 确认重启 → 重启后 Switch 为开，OAuth 登录可发起（authorizeUrl 为真实官网地址），设置文件含 `offlineAllowOfficialApi: true`。
10. 重启后再拨关 → 确认重启 → 恢复严格离线；取消确认对话框时不写盘、不重启。
11. 以 `ZCODE_OFFLINE_ALLOW_OFFICIAL_API=1` 启动：Switch 显示开且禁用（envLocked 提示）；设置值不被 env 覆盖写盘。
12. 在线模式（`ZCODE_OFFLINE=0`）或非桌面平台：登录界面不显示该 Switch。
