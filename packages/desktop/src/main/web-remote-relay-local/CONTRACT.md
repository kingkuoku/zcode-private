# web-remote-relay-local

离线模式（specs/offline-mode.md 规则 8）的手机远控本地仿真层：单端口 HTTP+WS，仿真
`@zcode/shared/web-remote-relay` 契约的 relay 服务端面，并托管离线构建内置的远控 SPA。
桌面 `webRemoteControlManager` 在 `relayWsUrl === "local://p2p"` 时以本模块替换官网 origin。

不变量：

- device 通道只接受本机回环来源（token 签发与 WS upgrade 双重校验），terminal 通道仅局域网。
- token 一次性：WS upgrade 即消费，未知/过期一律 `error{AUTH_FAILED}`。
- 单设备槽 + 单终端槽；第二台终端被拒（`KICKED`），旧会话不被顶替。
- `data{payload}` 只透传不解析；转发时重封装为服务端帧（入站 schema 为 strict，禁止携带 client_ts）。
- 静态服务只读打包资源目录；路径穿越防护 = relative 判逃逸 + realpath 复核；无扩展名路由回退 index.html。

## 与其它模块的交集

- 消费 `web-remote-relay` 的 contract schema（校验/常量），不反向依赖。
- manager 注入点在 `webRemoteControlManager.start/stop` 的 local 分支；SPA 侧由
  `packages/web` entry 的 `lp2p=1` 分支跳登录。
