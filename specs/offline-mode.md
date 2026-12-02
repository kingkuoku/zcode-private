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
8. **离线手机远控 = 本地 V2 relay 仿真**（v4.0.0 起，取代 v3 代 V1 仿真）：
   - 触发：`relayWsUrl === "local://p2p"` 哨兵（规则 6：只要离线恒为该值，不受官网 API 开关影响）。
   - Owner：新 managed 模块 `packages/desktop/src/main/web-remote-relay-local/`（`localRelayServer`）。**每窗口一个服务实例**，生命周期随远控 runtime start/stop 与 ready 失败路径。
   - 仿真协议子集（对上游 `@zcode/shared/web-remote-relay` contract 的最小实现，响应统一 `{code:0,data}` 官网格式）：
     - HTTP：`POST /api/v1/remote/token {role}` → 一次性 22 位 Base64URL token；`POST/GET/DELETE /api/v1/remote/device` → 单设备槽注册/列表/注销（device_sid 由 deviceMid 派生，online 取决于 WS 连接态）；`POST /api/v1/remote/notification/events` → 空应答（离线推送禁用）；`GET /*` → 托管离线构建内置的 web-remote SPA（extraResources `web-remote-control`，`/remote/v4` 回退 index.html，路径穿越防护 relative+realpath）。
     - WS `/api/v1/remote/ws2?token=&mid=`：token 非法/已消费 → `error{AUTH_FAILED}`；设备端 `auth_init` → `auth_ack{pair_status:waiting}`，**设备连接仅接受回环来源**（否则 `error{FORBIDDEN}`）；手机端 `auth_init{device_sid}` 命中 → 双方 `pair_status_ack{matched}`，第二台手机顶替旧端 `error{KICKED}`；`pair_status_query` → 应答；`data{payload}` 双向透传，relay 不理解内层业务协议。
   - 凭据模型：本地信任根 = **扫码动作**（device_sid 只存在于桌面展示的 QR 内）+ 一次性 WS token + 设备槽回环锁定；无官网账号 JWT 参与。安全边界即局域网可达性（沿用规则 5 的既有议题）。
   - 桌面旁路：`local://p2p` 分支在 manager 内合成 local 会话（fake login + V2Http baseUrl=本地 origin），跳过官网 JWT 必经校验与注册 HTTP；正常在线路径的 JWT 逻辑不变。
   - 手机旁路：QR URL 追加 `lp2p=1`；web entry 仅当**页面 origin 非官网域**且带该参数时跳过 OAuth 登录门直接进设备列表/连接（官网 origin 携带该参数无效，防伪造引导）。
   - WebRTC 跨网通道（v3 遗留）**不在本期**：调研结论——v3 实现依赖桌面 LAN 托管手机页 + 手动 SDP 粘贴，本就跨不了互联网；v4 下 LAN 场景由本地 relay 直转覆盖，跨网需公网托管改版 web app，前置条件不成立。信令窗口隔离设计保留在版本历史，待托管方案明确后再评估。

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

离线手机远控（规则 8）
  owner: web-remote-relay-local/localRelayServer —— 每窗口一实例，生命周期挂 manager start/stop
  manager.start: relayWsUrl === "local://p2p"
    → localRelayServer.start(windowId)   # HTTP+WS 绑 LAN；device 槽仅回环
    → 合成 local 会话（fake login，V2Http baseUrl=本地 origin）
    → resolveRegistration / getToken 全部命中本地端点，不触官网
    → QR/mobileRemoteControlUrl = http://<lan-ip>:<port>/remote/v4?sid=…&mid=…&lp2p=1
  手机浏览器
    → entry: origin 非官网域 && lp2p=1 → 跳过 OAuth 登录门 → openDevices/connect（同源 fetch）
    → POST /token{role:terminal} → ws2?token=… → auth_init{device_sid} → matched → data 透传
  runtime stop / ready 失败 → server.close()（端口释放、槽位清理）
```

## 已知边界

- Electron webRequest 只覆盖 Chromium 侧流量；Agent 子进程的 Node 出网靠共享 endpoint 解析收敛，绕过工具类的硬编码 URL 不在拦截面内（新增出网点必须走 `@zcode/shared` endpoint 解析）。
- 本地 P2P relay 绑定局域网属独立安全议题，不在本 spec 范围（规则 8 的凭据模型与其一致）。
- v4.0.0 起离线手机远控由 `localRelayServer`（规则 8）承接：`relayWsUrl` 的 `local://p2p` 哨兵在 manager 本地分支被替换为 `ws://127.0.0.1:<port>/api/v1/remote/ws2`，不回连官网中继。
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
13. 离线桌面开启手机远控：QR/连接 URL 的 origin 为局域网 IP:端口；手机（或 ws 仿真客户端）经本地服务完成 token→auth_init→配对→payload 往返，全程桌面抓包无官网 relay 连接；页面免官网登录直入设备列表。
14. 配对状态机回归：一次性 token 二次使用被 AUTH_FAILED 拒绝；第二台手机顶替旧端收到 KICKED；设备未连时手机收不到转发（waiting 态）；非回环来源声称 device 被 FORBIDDEN 拒绝。
15. `lp2p=1` 参数在官网 origin 上不触发本地模式；本地 origin 缺参数时仍走标准登录门。
