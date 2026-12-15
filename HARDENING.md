# magpie-dumate-hardened

百度搭子（DuMate）Magpie 供应商插件的**加固版**，基于 [R227BOUT/magpie-dumate](https://github.com/R227BOUT/magpie-dumate) v0.3.0（MIT）。
只改了一件事：**让插件不再被上游的「用户级限流」反复打穿**。

## 为什么需要它

实测（2026-12-15，4 个真实账号，官方客户端同形状请求）：

- 上游对**一个 bceAccountId** 有一个分钟级「交互窗口」，窗口内只容 **1 个 agent 回合**；
- 同一账号第 2 次请求立刻 429 `user_rate_limit_exceeded`，**换模型也照样 429**（窗口按账号不按模型）；
- 429 只给自定义头 `guard-retry-after-ms`（实测 3.8×10⁶ ~ 5.0×10⁷ ms，≈1h~14h），**没有标准 `retry-after`**；
- 宿主只认标准 `retry-after`，拿不到时长 → 用默认十几秒短冷却 → 到点再撞 → 「被限流·排在最后」死循环；
- 官方客户端自己每 50s 才轮询一次限流状态接口，说明服务端预期本客户端**低频**。

## 加固内容

1. **账号级串行闸**：同一 bceAccountId 同时只允许 1 个在飞请求。
2. **窗口令牌桶**：默认每 90s 放行 1 个新回合（`DUMATE_RATE_WINDOW_MS` 可调）。
3. **回合内豁免**：同一 agent 回合的多步工具调用共享 `turnKey`，不重复消耗窗口令牌 —— 这是把「一个回合 N 次请求」压回「一次交互」的关键。
4. **冷却透传**：429 时把 `guard-retry-after-ms` 换算成秒写回标准 `retry-after`，并附 `x-dumate-cooldown-ms`，宿主据此算出真实 `until`。
5. **账号冻结落盘**：`~/.cache/magpie/dumate-cooldown.json`（0600 原子写），跨进程、跨重启生效；冷却期内请求**本地短路**，不再打到上游。
6. **官方指纹头**：聊天 UA 用 `Go-http-client/1.1 ai-sdk/provider-utils/3.0.20 runtime/bun/1.3.14 DumateApp/1.0.100.585`，并补 `X-Dumate-Account-Id` / `X-Appbuilder-Dumate-Account-Id` / `X-Dumate-Prd-Source` / `X-Dumate-Request-Id` / `Baggage` / `Traceparent` 全套。

## 安装（另一台机器）

### 方式 A：本地目录（推荐，离线可用）

1. 把 `magpie-dumate-hardened` 整个目录拷到目标机器，例如
   `%USERPROFILE%\.config\magpie\plugins\node_modules\magpie-dumate-hardened\`
2. 在 `%USERPROFILE%\.config\magpie\plugins\package.json` 的 `dependencies` 里加一行：
   `"magpie-dumate-hardened": "file:./node_modules/magpie-dumate-hardened"`
3. 在 `%USERPROFILE%\.config\magpie\plugins.json` 的 `plugins` 数组里加：
   `{"spec": "magpie-dumate-hardened"}`
4. 重启 magpie，在供应商列表里会看到 **百度搭子 DuMate**（provider id 仍是 `dumate`）。

> 注意：provider id 与上游相同（`dumate`），所以**不要和原版同时装**，否则会抢同一个 id。

### 方式 B：tarball

```sh
magpie plugin add ./magpie-dumate-hardened-0.3.0-hardened.1.tgz
```

### 方式 C：从 GitHub（如果你把它推上去）

```sh
magpie plugin add github:<你的账号>/magpie-dumate-hardened
```

## 登录

与原版一致：桌面端复用（读 `%APPDATA%\qianfan-desktop-app\auth.json`）或浏览器登录后粘贴 Cookie。
**不需要**安装 DuMate 客户端也能用浏览器登录方式。

## 宿主侧建议（重要）

把该供应商的并发压到 1：

| 字段 | 建议 |
|---|---|
| `maxConcurrency` | 1 |
| `pluginConcurrency` | 1 |
| `maxSessions` | 1 |
| `autoSwitch` | true（撞 429 自动换号） |
| `maxAccounts` | 2~4（多账号是唯一能提升吞吐的维度） |

插件侧护栏已能拦住超额请求，但宿主并发=1 会让排队发生在插件内，而不是被上游 429。

## 可调环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `DUMATE_RATE_WINDOW_MS` | `90000` | 同账号两次「新回合」的最小间隔；实测 30s 不够、90s 稳定 |
| `DUMATE_COOLDOWN_FILE` | `~/.cache/magpie/dumate-cooldown.json` | 账号冻结落盘位置 |

## 排障

- **一直 429 且提示 `account window cooling`**：账号被冻结了。删 `~/.cache/magpie/dumate-cooldown.json` 可解冻（但上游那边可能仍在冷却）。
- **想确认是否真被上游限流**：`GET https://console.bce.baidu.com/api/dumate/user/rate_limit/check?clientType=desktop&enableTimer=true`（带 Cookie 与 `X-Dumate-Device-Id`）。注意返回的 `modelThrottleInfo.throttled` 是**模型降级**状态，与 user_rate_limit 无关。
- **设备 ID**：`1|windows.<HMAC-SHA256(MachineGuid,"qianfan") 64hex>`；插件沿用原版逻辑，不伪造。

## 许可

MIT，随上游。原版版权归 R227BOUT；加固部分同样以 MIT 发布。

