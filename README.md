# Agent Stream Gateway · AI 智能网关

[在线体验控制台](https://jiaru123456.github.io/agent-stream-gateway/) · [回放实验室](https://jiaru123456.github.io/agent-stream-gateway/replay.html) · [业务案例](#业务案例) · [系统架构](#系统架构) · [技术难点与设计取舍](#技术难点与设计取舍) · `0.2.1-alpha.4`

用于排查 Agent 工具调用和流式响应故障的轻量级本地网关。支持原生 Chat、原生 Messages 和 Chat 转 Messages。默认使用合成上游，无需购买服务器、部署外部数据库或申请模型密钥。

**上游返回 HTTP 200，应用就能执行工具了吗？** 假设模型并行调用两次同一个工具，第二次调用的 JSON 少了一片。如果应用立即执行第一次调用，重试整轮请求时就可能重复执行。

网关按调用序号拼接参数，等整轮校验通过后才交付工具调用。在这个例子里，两次调用都会被拦截。应用仍负责业务授权、幂等处理和工具执行。

![离线控制台中的合成请求、耗时、协议分布及交付统计](docs/console.png)

## 90 秒体验

**直接在线体验**　打开[演示站](https://jiaru123456.github.io/agent-stream-gateway/)，选择「兼容性测试」并点击「运行全部」。页面仅使用合成数据，协议解析和故障判断都在浏览器内完成。演示站不提供可远程调用的模型接口。

**从源码体验**　使用 Node.js 24.12 或更新的 24.x 版本。在仓库根目录运行以下命令，先看一次工具调用通过，再看参数缺片被拦截。无需安装依赖。

```sh
node src/cli.ts parallel
node src/cli.ts missing
```

**离线体验**　下载源码后解压，用浏览器打开 `docs/index.html`，将同目录的 `replay.html` 一并保留。若需要把两页打包成一个文件，按[启动本地网关](#启动本地网关)中的前两条命令安装并构建，打开 `dist/index.html`。初始的 32 条记录是合成样本，刷新后恢复初始数据。

1. 打开「兼容性测试」，点「运行全部」。6 项检查包含两个故障样例。每次重跑都会清除所选用例的旧结果。若管理请求中断，页面会区分「未完成」与「未执行」。准确识别并拦截故障时，测试通过，请求记录仍然标为异常。
2. 打开「参数缺片」的请求详情。上游 200、下游 502、失败工具索引 1、交付数 0。再看「流式中断」，下游已经是 200，结果码仍为 `incomplete_stream`。
3. 打开「回放实验室」，在「并行调用」和「模拟参数缺片」间切换。通过分片、参数和结束状态判断应用能否安全地取得工具调用。
4. 查看「跨协议工具调用」。客户端按 Chat 提交工具定义，上游返回 Messages 事件，客户端仍收到两个带不同 ID 的 Chat 工具调用。

回到概览，切换「预置示例」和「浏览器实测」。示例 P95 来自 32 条预置记录。解析 P95 只统计本页运行测试时的浏览器处理耗时，不含网络传输。两组样本分开统计。本机控制台的 P95 耗时取自实际经过网关的请求。

## 业务案例

在[出行结算实验室](https://github.com/jiaru123456/agent-settlement-lab)中，一笔订单净额比到账多了 1,900 元。助手需要先查账单和回单，才能解释其中的 640 元手续费与 1,260 元未清款。可以先打开[结算工作台演示](https://jiaru123456.github.io/agent-settlement-lab/)查看单据。两套公开网页各自在浏览器中独立运行，不互发请求，也不共享追踪记录。

**本机核对两轮请求**　将两个仓库放在同级目录，分别安装依赖并构建本机页面。按[联调说明](https://github.com/jiaru123456/agent-settlement-lab/blob/main/docs/agent.md)准备演示环境，在结算项目根目录运行以下命令。

```sh
python scripts/start_pair.py ../agent-stream-gateway
```

1. 在[本机工作台](http://127.0.0.1:8765/)选择 `RL-0531`，截止日设为 5 月 31 日。点击「这笔差额怎么来的？」，展开「调用明细」查看两个网关追踪号。
2. 使用联调说明中的演示管理口令打开[联调控制台](http://127.0.0.1:8798/)。刷新「请求记录」，分别搜索两个追踪号。第一轮交付两个查询调用，第二轮交付一个整理调用。金额由结算服务计算，网关只记录调用摘要。

联调脚本使用专用合成上游，在本机验证 HTTP、工具调用与追踪。控制台显示「合成联调」，停用通用文本探测，不访问外部模型，也不产生模型费用。端口如有调整，以启动日志为准。普通 New API 模式会访问配置的真实上游，手动确认的探测和业务请求都可能产生费用。

## 系统架构

本机服务使用 **TypeScript、Node.js 24 和 Fastify 5**。同一进程内的调用接口与管理接口分别鉴权，默认只监听回环地址。控制台和回放页面使用 React 19 与 Vite 7 构建。

```mermaid
flowchart TB
    Client["Agent 应用"] -->|Chat 或 Messages| Gateway["调用接口 · 8787"]
    Panel["本机控制台"] --> Admin["管理接口 · 8788"]
    Admin -->|预设检查| Gateway
    Gateway --> Route["限流、并发控制与协议适配"]
    Route -->|默认| Mock["内置合成上游"]
    Route -->|显式配置| Live["固定的 New API 上游"]
    Mock --> Parse["解析 JSON 或 SSE，校验工具调用"]
    Live --> Parse
    Parse --> Output["按客户端协议返回响应"]
    Gateway -.->|写入请求摘要| Memory["内存中的最近记录"]
    Admin -->|查询摘要| Memory
    Memory -.->|可选| SQLite["工作线程写入 SQLite"]
```

**公开演示在浏览器内独立运行。** [离线控制台](src/console-offline.ts) 将合成事件切成每段最多 13 字节的数据块，交给与网关共用的解析器，复现跨片段的字符和工具参数。它不会访问图中的本机端口或真实上游。要验证 HTTP 鉴权、网络断连和取消传播，请在本机运行 `pnpm smoke`。

## 技术难点与设计取舍

| 难点 | 处理方式与代价 | 验证用例 |
| --- | --- | --- |
| 并行工具的参数交错到达 | 按序号归并片段，检查调用 ID、函数声明和参数结构。收到 Chat 的 `[DONE]` 或 Messages 的 `message_stop` 后才交付已验证的整批调用。这会延后首个工具的交付，换来对整轮参数的完整检查。 | [交错分片与缺片](tests/core.test.ts) |
| 正文发出后流突然中断 | 工具调用之前的正文可以先显示。此时 HTTP 状态已固定，连接仍可写时，网关发送错误事件并省略成功结束标志。客户端须检查流的结尾，已发出的正文无法撤回。 | [HTTP 200 后的错误](tests/gateway.test.ts) |
| 两种协议的事件顺序不同 | 将 Messages 的内容块序号与工具调用序号分开处理，保留文本与工具的相对顺序。仅转换能准确表达的字段，遇到不支持的参数就提前拒绝。 | [跨协议事件映射](tests/messages.test.ts) |
| 心跳持续到达，模型却没有产出 | 每个非空数据块都重置空闲计时器，总时限独立计时。这样能容忍较慢的分片，同时限制并发名额的占用时间。长任务需要相应调整总时限。 | [心跳与超时](tests/stream-integrity.test.ts) |
| 诊断信息与隐私保护 | 只记录状态、耗时、用量等白名单字段，按需由工作线程异步写入 SQLite。可定位失败的工具序号，但无法从摘要还原原始提示词或参数，故障回放使用合成样例。 | [摘要白名单与存储降级](tests/store.test.ts) |

**本版回归**　`pnpm test` 在本机通过 81 项自动化测试，使用合成数据，未调用真实模型。控制台的 6 项兼容性演示是其中一组可交互场景。[结束原因测试](tests/checks.test.ts)覆盖缺失、重复、错序和类型不符的情况，即使收到了结束标记也不能通过。Chat 文本预期 `stop`，工具调用预期 `tool_calls`，原生 Messages 文本预期在 `message_stop` 前收到带 `end_turn` 的 `message_delta`。

[自动检查](.github/workflows/check.yml)会在主分支、开发分支推送和向主分支提交 PR 时构建并比对 Pages，随后运行回环测试。修改前端后请先运行 `pnpm build:pages`。

## 启动本地网关

使用 Node.js 24.12 或更新的 24.x 版本、pnpm 11。首次安装需要访问包源。默认使用合成上游和内存，调用过程不依赖外部服务。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
pnpm dev
```

打开 [本机控制台](http://127.0.0.1:8788/)，运行全部测试，就能看到网关实际处理的请求。新启动的内存模式没有预置记录。调用端口为 `8787`，管理端口为 `8788`，都只监听 `127.0.0.1`。按 Ctrl+C 停止。再次启动时可以直接运行 `pnpm dev`。

| 命令 | 用途 |
| --- | --- |
| `pnpm check` | 严格类型检查、自动化测试、离线与本机页面构建，逐字节核对 `docs/` 发布文件 |
| `pnpm check:pages` | 使用刚构建的 `dist/` 检查两个页面和 `.nojekyll`，不会改写发布文件 |
| `pnpm build:pages` | 重新构建并更新 `docs/` 中的两个静态页面。GitHub Pages 使用 `main` 分支下的 `/docs` 目录 |
| `pnpm smoke` | 启动临时回环服务，逐条验证三种协议的 JSON、SSE、取消传播和并发名额恢复。忽略本机 .env |
| `pnpm replay parallel` | 命令行回放，也可选择 `missing`、`broken`、`text`。预期的故障返回退出码 0 |
| `pnpm dev:console` 和 `pnpm dev:web` | 分别开发离线控制台和回放页面。先用 `pnpm build` 生成回放文件 |
| `node src/cli.ts parallel` | 无需安装依赖的最小协议演示，只需 Node.js |

## 第一个请求

在网关运行时打开另一个终端。默认令牌只用于回环地址上的演示模式。

```sh
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer local-demo" \
  -H "Content-Type: application/json" \
  -d '{"model":"demo-text","stream":true,"messages":[{"role":"user","content":"对比两周骑行量"}]}'
```

将模型改为 `demo-broken` 可观察部分正文后收到的错误对象。工具场景需要声明示例函数，可以直接发送预置请求。

```sh
node --input-type=module -e "import {fixtureRequest} from './src/replay.ts'; console.log(JSON.stringify(fixtureRequest('missing')))" \
  | curl -sS -i http://127.0.0.1:8787/v1/chat/completions \
    -H "Authorization: Bearer local-demo" -H "Content-Type: application/json" --data-binary @-

curl -sS http://127.0.0.1:8788/admin/traces -H "Authorization: Bearer local-inspect"
```

用响应头 `X-Trace-Id` 对照上游 HTTP、下游 HTTP、最终状态、工具交付数与耗时。模拟回答固定，不会按输入内容做推理。

原生 Messages 使用独立的请求头。控制台「接入与配置」中也可以复制三种路径的命令。

```sh
curl -N http://127.0.0.1:8787/v1/messages \
  -H "x-api-key: local-demo" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model":"demo-text","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"请给出骑行周报"}]}'
```

| 演示别名 | 行为 |
| --- | --- |
| `demo-text` | 合成骑行周报，支持普通和流式响应 |
| `demo-parallel` | 需要声明 `get_rides`。返回两组调用，回传两个工具结果后给出固定周报 |
| `demo-missing` | 仅流式。第二个工具参数缺片，校验失败 |
| `demo-broken` | 仅流式。连接在一段正文之后中断，无成功结束标志 |
| `demo-bridge` | 从 Chat 入口访问时转换为 Messages。提供 `get_rides` 可测试两次调用，否则返回文本 |

## 可选的 New API 上游

真实模式会把业务内容发往配置的目标，可能产生费用。内置模拟服务只验证协议，不证明某个已部署的 New API 版本或真实模型兼容。

1. 在私有环境中复制 `.env.example` 为 `.env`，设置 `SB_MODE=new-api`。分别生成 `SB_GATEWAY_KEY` 和 `SB_ADMIN_KEY`，各至少 24 位。可独立执行两次 `node -p "require('node:crypto').randomBytes(32).toString('hex')"`。
2. 明确填写受信任的 `NEW_API_ORIGIN` 根地址，使用 HTTPS 或受控回环 HTTP，不含路径、查询、凭据或 `/v1`。填写该实例发放的 `NEW_API_KEY` 和授权的 `NEW_API_MODEL`。三个密钥必须互不相同。
3. 选择不含敏感信息的 `SB_MODEL_ALIAS`，默认 `ride-lab`。根据下表选择 `SB_EGRESS`。重新启动。`GET /v1/models` 只列出本地别名。
4. 使用管理密钥登录本机控制台，核对费用后，手动确认单次测试。每次只请求固定短文本，最多输出 32 个 token。每个确认编号仅允许触发一次，进程内保留最近 1,024 个编号。确认记录不会跨重启保留。请求中断后不要直接重发，应先查看上游记录。
5. 首次联调先在自有实例验证同一模型，再经网关测试普通文本、流式工具和两轮结果回传。真实模式的业务请求直接转发，无控制台确认弹窗。测试客户端应关闭自动重试，并检查上游自己的重试设置。改回 `SB_MODE=mock` 后重启即可切回合成数据。

| 客户端 | 上游 | 选择方式 | 认证及结果 |
| --- | --- | --- | --- |
| Chat | Chat | `SB_EGRESS=chat` | Bearer，Chat JSON 或带 `[DONE]` 的 SSE |
| Messages | Messages | `SB_EGRESS=messages` | x-api-key 和 anthropic-version 2023-06-01，原生消息或事件 |
| Chat | Messages | `SB_EGRESS=messages` | 接收 Bearer，网关构造 Messages 的认证头并转回 Chat |
| Messages | Chat | 不支持 | 在访问上游前返回 400 |

## 运行限制与协议边界

- **故障处理**　首帧前失败返回 HTTP 错误。正文已发出后，在连接仍可写时追加错误事件，省略正常结束标志。客户端应同时检查结束标志、结束原因和流内错误。已发送正文无法撤回。网关每个生成请求只尝试一次，业务连接或管理探测断开后，会向上游发送取消信号并释放本机并发名额。实际扣费由上游决定。
- **协议子集**　支持单候选、文本、有限函数工具及配对结果。Chat 转 Messages 会把 system 提升到顶层，将连续工具结果合并为按 ID 关联的用户消息。跨协议不接受 `max_completion_tokens`、温度大于 1 或强制工具选择。未实现视觉输入、推理块、任意 JSON Schema、自动执行工具或反向转换。
- **响应完整性**　Chat 流中显式响应 ID 必须一致，后续片段可以省略 ID。发生冲突时报 `response_id_mismatch`。没有非空白正文也没有有效工具调用时报 `empty_response`。
- **参数精度**　JSON 输入及工具参数拒绝重复键、超过 128 层的嵌套、不能按原数值往返转换的数字和超出安全范围的整数。长业务 ID 请使用字符串，例如 `{"id":"9007199254740993"}`，并把工具对应字段声明成字符串。
- **限制**　请求体 1 MiB，最多 8 个工具调用，每组参数 64 KiB，真实请求输出上限 2,048 token。单个下行 SSE 事件按 UTF-8 编码后连同字段名及分隔符最多 256 KiB。较大的工具批次在整批校验后按序分帧。应用收到完整结束标志后再执行工具。
- **限流与超时**　默认每分钟 60 个请求、并发 8。流式请求等待首个字节或后续字节的空闲上限为 30 秒（`SB_IDLE_MS`）。收到非空数据块就重新计时，包括心跳、注释和不完整的事件。总超时默认 120 秒（`SB_TIMEOUT_MS`），不随心跳延长。
- **可观测性**　本机控制台按最近 100 条摘要统计。成功率按已转发且未主动取消的请求计算，只有完整交付计入成功。P95 取最近请求总耗时的第 95 百分位。首包耗时指网关开始交付响应的时间。
- **用量**　[用量回归](tests/stream-integrity.test.ts)覆盖 Chat 的 JSON、流式响应及 Messages 中断。请求详情用「—」表示未知，已报告的零值显示为 0。原生与桥接模式都保留 Messages 起始事件报告的输入量，若在 `message_delta` 前中断，输出量保持未知。Chat 未提供用量时保留未知，提供分项但省略总量时按输入与输出相加。总量与分项矛盾时返回 `invalid_response`。Chat 流的 `stream_options.include_usage` 只控制向客户端发送用量帧。
- **流式终值**　中间帧的计数只做格式校验。结束帧可携带用量，之后至多接受一帧与其一致的独立用量。重复独立帧或冲突的终值会触发 `invalid_event`，清空争议计数并阻止工具交付。若已收到可信的用量但工具参数缺片，离线控制台与服务端都会保留已报告的计数。
- **存储**　`SB_STORAGE=memory` 重启清空。选择 `sqlite` 时由内置 SQLite 自动建库，演示和真实模式分别写入 `data/traces.mock.sqlite`、`data/traces.sqlite`。旧库会补齐字段，升级前请先备份。最多保留最近 24 小时、10,000 条可查询记录。写入队列上限 1,000，存储异常时降级并提示。
- **隐私**　仅保存通过鉴权和请求体解析后的调用摘要。摘要含模型别名，请避免在别名中使用客户名称等敏感信息。请求正文、提示词、工具参数、原始响应、密钥和上游地址均不写入摘要。模拟凭据公开且仅用于本机。禁止把服务端口开放到公网。公开演示可使用 `docs/` 下的静态站点，或单独分发离线文件 `dist/index.html`。
- **范围**　当前为单用户本地 Alpha，采用环境变量配置单个固定上游。管理页面可查看配置和运行预设检查，不支持修改密钥或任意转发。无租户计费、任务持久化、多模型自动路由和生产高可用部署。

## 阅读源码

| 入口 | 内容 |
| --- | --- |
| [协议核心](src/core.ts)、[JSON 校验](src/tool-json.ts) 和 [Messages 转换](src/messages.ts) | SSE 逐字节解码、工具拼接与校验、协议映射 |
| [网关](src/server.ts) 和 [配置](src/config.ts) | 认证、固定路由、限流、超时、背压与取消 |
| [管理服务](src/admin.ts) 和 [检查规则](src/checks.ts) | 控制台数据、预设请求、断言和探测去重 |
| [诊断记录](src/store.ts) 和 [写入线程](src/store-worker.ts) | 白名单、过期清理、SQLite 迁移 |
| [控制台](console/) 和 [回放](web/) | 两种构建方式，在线管理与离线展示隔离 |
| [自动化用例](tests/) 和 [回环测试](scripts/smoke.ts) | 正常路径、故障边界与网络层验证 |

## 项目说明

Agent Stream Gateway 是个人独立开发的协议调试作品。New API 是可选的 HTTP 上游，本项目没有捆绑该服务，也未获得其官方背书。

前端组件、图标和服务端框架的许可见[第三方声明](THIRD-PARTY-NOTICES.txt)。本项目自身暂未指定开源许可证。
