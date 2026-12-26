<h1 align="center">Pi Provider QwenWork</h1>

<p align="center">在 Pi 编码代理中使用已登录的千问办公模型。</p>

<p align="center">Windows · Pi Provider · 本地环回网关</p>

---

## 项目介绍

Pi Provider QwenWork 为 [Pi 编码代理](https://github.com/earendil-works/pi) 注册 QwenWork 模型提供方，使用本人已登录的千问办公桌面账号。扩展通过本机环回兼容接口提供对话、流式响应和工具调用能力。

## 核心功能

- 安装后自动注册 qwenwork Provider，复用本人已有的桌面登录态。
- 支持已声明的 Flash、Pro 和 Max 等模型档位，实际可用性取决于账户及上游。
- 支持流式响应、工具调用、图片输入及思考内容。
- 支持企业 VPC 账号；注意下文 TLS 限制。
- 本地网关限定环回，错误收尾和脱敏诊断帮助定位长回合停滞。

## 使用前准备

- **Windows**（凭据解密依赖 DPAPI）。
- 已安装并**已登录**千问办公桌面客户端（QwenWorkCN）。扩展不弹窗登录，只读取 App 已有的登录态。
- Node `^22.19.0 || >=24.0.0`（Pi 自身要求）。

## 快速开始

### 从 npm 装（推荐）

```bash
pi install npm:@xiao-hans/pi-provider-qwenwork
```

`pi list` 确认已登记；`pi --list-models qwenwork` 应能看到三个档位。想先试一次而不写进 settings：

```bash
pi -e npm:@xiao-hans/pi-provider-qwenwork
```

### 手动放进扩展目录

把本目录放进 Pi 的扩展目录即可（Pi 会自动发现含 `index.js` 的子目录）：

```
# 用户级
%USERPROFILE%\.pi\agent\extensions\pi-provider-qwenwork\

# 或项目级
<你的项目>\.pi\extensions\pi-provider-qwenwork\
```

两种装法都无需 `npm install`——本扩展**零运行时 npm 依赖**，`lib/` 与 `research/` 已自带全部实现。

## 使用

```bash
# 确认注册成功（应看到 provider=qwenwork 的 qwen3.8-flash / pro / qwen3.8-max-preview）
pi --list-models qwenwork

# 一次性对话
pi -p "你好" --model qwenwork/qwen3.8-flash

# 交互模式里用 Ctrl+P 切到 qwenwork
pi --model qwenwork/pro
```

| 模型 id | 档位 | 倍率 | 说明 |
|---|---|---|---|
| `qwen3.8-flash` | 标准 | ×0.1 | Qwen3.8-Flash，日常首选（旧写法 `flash` 仍可用） |
| `pro` | 高级 | ×1 | 默认档 |
| `qwen3.8-max-preview` | Max | ×1.1 | 新 |

均为 1M 上下文、32K 输出、支持图片与思维链。

## 企业 VPC 租户

若你的账号属于企业 VPC 版（凭据 JWT 的 `iss` 形如 `https://<tenant>.vpc.qwenwork.cn/...`），`lib/endpoint.js` 会自动把签名端点派生到租户网关，无需任何配置。TLS 证书放行仅作用于该 VPC 网关请求跳（不再修改 `NODE_TLS_REJECT_UNAUTHORIZED`），进程内其余 HTTPS 连接仍保持严格证书校验。如需使用企业私有 CA 根证书，可设置 `QWEN_VPC_CA_CERT=/path/to/ca.pem`（校验失败直接报错，不会静默降级）。

## 工作原理

Pi 通过本机环回的 OpenAI 兼容接口连接 QwenWork。扩展将本机已授权的账号和上游会话交给适配层，转换请求与流式响应，再注册为 Pi 的模型 Provider。凭据处理、会话及网络适配在 `lib/` 内实现，`index.js` 为宿主入口。

## 安全边界

- 本地网关只绑 `127.0.0.1`，且要求环回来源 + 进程内生成的 `Bearer` 共享密钥（常量时间比较）；密钥不落盘、不进日志。
- 凭据只在内存中传递；`describeCredentials()` 输出掩码摘要。
- 扩展不向千问办公上游之外的任何地址发起请求。

## 流式响应与异常处理

长时间任务里最容易出现的症状是：模型忽然没了输出、界面一直转、又没有任何报错。
根因通常不在模型，而在代理把「异常结束」说成了「正常结束」。本插件的 shim 按下面五条收尾：

| 情况 | shim 行为 |
|---|---|
| 已开流后上游静默（首个数据块前 90s / 之后 300s） | 写带 `timeout` 标记的 `error` 帧 + `[DONE]`，并 abort 上游；由 Pi 按既有设置执行有界重试 |
| 上游没给 finish 帧就断流 | 有产出 → `finish_reason: "length"`（截断如实上报）；无产出 → `error` 帧 + `network_error` |
| 流里出现过 `tool_calls`，上游却标了 `stop` | 纠正为 `finish_reason: "tool_calls"`，否则下游的 agent 循环会停在工具调用之前 |
| 整回合只有思考、正文与工具调用都没有 | `error` 帧（`empty_answer`）+ `network_error`，让下游重试（实测过 340s 思考、9.5 万字符思考链、0 正文） |
| 客户端中途断开 | abort 上游请求，取消的回合立刻停止生成 |

`FIRST_CONTENT_TIMEOUT_MS`（90 秒）此前只有声明和注释、没有代码引用；现在它是真实的
首帧预算：上游「接了单没排上」的排队态会在 90 秒内明确失败，而不是拖满 300 秒。

空闲超时消息为 `upstream idle timeout: no data for <N>ms`。Pi 根据错误文本识别
可重试的传输故障；`timeout` 标记使该错误进入既有重试策略，重试开关、次数和退避
仍由 Pi 管理。shim 在响应开流后仅报告错误并结束该流，不自行重放请求。

回归测试：`npm test`（`node --test test/unit/stream-robustness.test.mjs`），使用本地
HTTP 假上游验证部分思考后的空闲超时、正常完成与用量、客户端取消，以及请求关联
和本地事件循环阻塞的诊断记录。

## 流停滞诊断

诊断事件追加到系统临时目录的 `pi-qwenwork-trace.log`（JSONL，2MB 上限）。
每个插件使用独立诊断文件，避免不同宿主的日志相互覆盖。
（`test/unit/trace-sandbox.mjs` 已统一处理），否则故障注入的伪数据会混进
真实排障日志。
每条事件包含 `source: "pi-provider-qwenwork"`、进程 `pid` 和单次请求的 `requestId`；
Pi 会话中保存的响应 ID 为 `chatcmpl-<requestId>`，可直接关联日志。同一对话的
`upstreamSessionId` 与单次请求 ID 分开记录。

| 字段 | 含义 |
|---|---|
| `upstreamRequestIds` | 上游响应中的 request/trace 关联头；上游未提供时为空对象 |
| `lastChunkAt`、`idleMs` | 本地读取循环最后取到原始数据块的时间及距今毫秒数；还未收到数据时，时间为 `null` |
| `upstreamChunks`、`upstreamBytes` | 本轮读取到的数据块数与字节数 |
| `thinkingChars`、`outputChars`、`toolCallsEmitted`、`usageSeen` | 思考、正文、工具和用量的进度摘要，不含原文 |
| `eventLoopDelayMs` | 流读取期间以 20ms 分辨率采样的事件循环延迟 max/p99，已从纳秒换算为毫秒；没有样本时为 `null` |
| `watchdogDelayMs` | 看门狗回调相对预定时刻的迟到量，使用单调时钟计算 |
| `abortReason` | 本地终止上游的原因，用于区分空闲超时与客户端取消 |

`idle-watchdog-fired` 与 `stream-end` 会记录完整进度快照。日志只收集指定的关联头，
不保存提示词、模型输出原文、Authorization 或 Cookie。事件循环延迟与回调迟到量
用于识别本地阻塞线索；数据块时间是本地读取时间，不是远端生成时间。历史日志中
缺失的观测字段不能事后补回。

### 每个请求都必须留下一条终止记录

每个请求记录一个明确的终止状态：`reject`（带
`reason`：`method` / `loopback` / `auth` / `body-too-large` / `body-read-failed` /
`invalid-json` / `no-messages` / `no-user-message` / `signer-session`）、`upstream-fail` /
`upstream-rejected` / `stream-end`，或 `request-end`（带 `stage` 与 `ended` 标志，
`ended:false` 为客户端提前断开、`ended:true` 为处理器抛异常后由外层回 500）。

回归测试：`npm test`（含 `test/unit/chat-shim-request-observability.test.mjs`，其中
一个用例只写半截 JSON 就拆掉 socket，验证它不再悬挂且一定留下可读的终止记录）。

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `QWEN_VPC_CA_CERT` | 未设置 | 企业 VPC 自定义 CA 根证书（PEM）路径；严格校验，读取或解析失败直接报错 |
| `QWEN_VPC_INSECURE_TLS` | 未设置 | 设为 `1` 时，允许对非默认公有云网关的自定义 HTTPS origin 跳过证书校验 |
| `QWEN_CONNECT_CRED_CACHE` | 启用 | 设为 `0` 时关闭进程内凭据指纹缓存（每次请求重新解密） |
| `QWEN_CONNECT_CRED_INLINE` | worker 线程 | 设为 `1` 时禁用 DPAPI worker 线程，强制同步 inline 解密 |
| `QWEN_CONNECT_TRACE_MODE` | `async` | 设为 `legacy` 时回退同步写盘模式（异步环形缓冲回滚开关） |
| `QWEN_CONNECT_TRACE_PATH` | 临时目录 `pi-qwenwork-trace.log` | 覆盖诊断日志输出路径（单测必须重定向） |

## 已知边界

- 复用 App 登录态意味着：App 退出登录后，扩展会随之报未登录，需重新打开 App。
- 上游对**超高重复输入**（如 `'测'.repeat(500)`）的 `pro` 档可能长时间不返首包，属上游行为，网关已加空闲超时兜底。
- **思考链无法关闭**：QwenWork 网关服务端强制思考，实测对 `enable_thinking:false`、`chat_template_kwargs.enable_thinking:false`、`reasoning_effort:"none"` 等客户端字段全部无视（research/buddy2api-probes/probe-disable-thinking.mjs 五变体对照）。宿主设 thinking="off" 只是不请求思考，并不能关掉它。下游应从 thinking 块恢复正文（pi-hermes-memory 已内置该兜底）。
- 千问办公 App 大版本升级偶发改变请求契约（历史上 1.0.6→1.2.0 曾因缺 `business` 字段恒定 503）。本扩展的签名逻辑随 `dsh-qwen-connect` 维护，若失效请回溯其排查手册。

## License

MIT。`research/wasm.bin` 提取自官方 `@qoder-ai/qoder-agent-sdk`，版权归其原作者；本仓库仅为互操作目的复用。

> **来源说明**：`lib/` 与 `research/` 下的推理链代码 vendored 自
> [gaoqiaoliangjie666/dsh-qwen-connect](https://github.com/gaoqiaoliangjie666/dsh-qwen-connect)
> 的衍生版（含企业 VPC 支持），原始协议逆向 / WASM 签名成果归属上游作者，MIT 许可。
> 本仓库提供 Pi 扩展入口（`index.js`）及流收尾的宿主兼容适配；
> 凭据、WASM 签名与上游推理协议沿用共享实现。
