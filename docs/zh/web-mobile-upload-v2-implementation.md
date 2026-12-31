# Web Mobile 游戏包直传与自动登记 V2 落地方案

本分支已实现 Web Mobile V2 构建与上传核心流程。下文第 0 节记录本版实际接入方式与边界，后续章节保留协议设计和联调验收要求；本地测试通过不表示服务端及 PinK UI 已完成联调。

## 0. 本版实现与接入（2026-12-31）

实现分支：`fix/restore-web-mobile-main-20261230`。

### 实现位置

- `src/core/builder/platforms/web-common/v2/transport.ts`：HTTPS JSON、业务响应解析、会话加密 transport 扩展点。
- `src/core/builder/platforms/web-common/v2/material.ts`：流式 ZIP、大小限制、AES-256-GCM、COS CRC64/MD5、原子记录保存。
- `src/core/builder/platforms/web-common/v2/upload.ts`：首签、COS PUT、缺片对账与补签、complete/status、恢复及跨进程互斥。
- `src/core/builder/platforms/web-mobile/src/upload-v2.ts`：构建生命周期、内存密钥、取消信号与平台上传入口。
- `src/lib/builder/builder.ts`：公开 `setWebUploadTransport()`，供执行构建的宿主进程注册通信适配器。

### 构建和上传

在 `packages['web-mobile']` 中设置 `uploadEnabled: true`，并提供 `appid`（十进制字符串）、`versionName`、`uploadEnv`、登录令牌和现有 Bridge 流程返回的 `bridgeLink`。普通构建默认不取号；显式 `nextStages: ['upload']` 会启用准备。仍保留原有 Bridge 注入行为，不能将关闭上传准备理解为取消 Bridge 的既有要求。

构建开始请求 `/context`，构建结束保存密文到项目 `temp/web-upload-v2/<build-id>/package.bin`；编译配置中只保留 `uploadBuildId` 等非密钥字段。随后可执行上传阶段，或通过构建时的 `nextStages` 连续上传。单独上传/重启恢复需要重新提供当前账号的令牌，不会再次取号、打包或加密。

本版模板入口固定为 `index.html`；指定其他入口会在取号前明确报错。当前分支没有自定义 `src/view/build-config-host.ts` / `build-config.tsx`，使用平台 schema 和构建 hooks 接入；不声称已补齐游戏选择器或 PinK 自定义状态面板。

`maxFileSizeBytes` 按本次产品要求限制**加密前 ZIP**：大于阈值报错，等于阈值允许；上传密文比 ZIP 多 28 字节。远端协议部分段落仍描述限制完整密文，服务端联调时必须确认这一差异。

### 分片读取与并发

分片 PUT 使用异步文件读取，将指定字节范围完整读入 Buffer 后上传；处理短读和文件提前结束，并在读取期间检查取消。单个包最多同时处理 3 片，某片完成后才读取下一片。应用侧分片 Buffer 占用约为 `3 × chunk_size`，实际峰值还包括 HTTP 实现的复制和网络缓冲。整包 PUT、ZIP、加密和摘要计算仍使用流式处理。

读取完成、发送 PUT 前再次检查取消、上传截止时间和签名有效期。任一分片失败后停止领取新片，等待所有在途请求结束，再进行 status/progress 对账、必要的补签或 complete；只补传服务端仍缺失的片。取消时向在途请求传递 AbortSignal，等待它们结束后释放上传锁，避免迟到回调继续提交。

并发上限当前固定为 3，未暴露配置项。已通过并发上限、失败后缺片重试、取消、截止时间、实际 Buffer 字节范围和 EOF 测试；实际网络吞吐量及内存峰值仍需服务端联调测量。

### 请求方式与通信适配器

V2 六个接口都是 `POST` JSON，公共前缀 `/api/game/web/package/v2/direct`。默认 transport 参考 `cocos-pal-sudv2` 使用以下请求头，手动拒绝重定向，不隐式重放请求：

| 请求头 | 取值规则 |
| --- | --- |
| `Content-Type` | 固定 `application/json` |
| `x-sud-at` | `options.accessToken` → `OPENPAAS_ACCESS_TOKEN` → `SUD_ACCESS_TOKEN`，选择后转字符串并 trim；缺失报错 |
| `x-sud-encrypt-request` | 固定字符串 `'true'`，与 SUDV2 兼容；不代表已执行会话握手 |
| `x-sud-key-id` / `x-sud-device-id` | 默认 transport 不伪造，由注册的 Pink 会话适配器负责 |

API 地址同样遵循 SUDV2：`options.uploadBaseUrl` → `OPENPAAS_UPLOAD_BASE_URL`；没有有效自定义地址时按 `options.uploadEnv` → `OPENPAAS_UPLOAD_ENV` → `SUD_UPLOAD_ENV` → `prod` 选择 dev/fat/prod 地址。自定义地址 trim 并移除尾部斜杠，同时保留 Web V2 的 HTTPS 校验。

COS 使用签名返回的 HTTPS URL 执行 PUT，不携带 Pink 登录令牌或 `x-sud-encrypt-request`。`Content-MD5`、`Content-Type` 等签名头使用服务端返回值，不以本地摘要覆盖；数值头按 SUDV2 转为字符串。流式上传需要的 `Content-Length` 按实际字节范围补充；若签名已给出该头，则验证长度一致并避免大小写重复。

默认请求统一使用 `requestOpenPaasApi`：`api` → `transport.request`（兼容包装）→ `requestOpenPaasApi` → `fetch`。`requestOpenPaasApi` 直接接收业务对象，统一负责 JSON 序列化、Content-Type、鉴权头、拒绝重定向、HTTP 状态、JSON 解析和 `ret_code` 检查；`api` 返回业务 `data`。不再保留 `postJsonEnvelope` 中间层，普通请求不需要宿主另外实现 transport。

HTTP 错误保留状态码和 `Retry-After`，业务错误保留 `ret_code` 及恢复需要的 `data`，不把响应正文直接写入异常日志。与 SP 不同，Web V2 首签结果不明时不能重放，因此不复制 SUDV2 的通用 POST 自动重试；重试由上传状态机按端点和当前状态决定。

需要会话加密的环境设置 `requireSessionEncryption: true`，并在**实际执行 builder hooks 的进程**调用 `await builder.setWebUploadTransport(factory)`。factory 接收 `{ baseUrl, accessToken, requireEncryption }`，返回：

```ts
interface PinkTransport {
    identity: string;
    request(path: string, body: unknown, signal: AbortSignal): Promise<unknown>;
}
```

`identity` 必须来自宿主已认证账号，且跨令牌刷新保持稳定。`request` 负责现有 Pink 会话握手、`x-sud-key-id` / `x-sud-device-id`、请求封装和响应解封，返回解封后的 `{ ret_code, ret_msg, data }`。必须遵守取消信号，不得自行重放 `/context`、`/upload-url` 或 `/complete`。接口未提供握手及报文加密的完整实现，本仓库不猜测这些算法。

未注册加密适配器且要求会话加密时直接报错。普通请求收到 HTTP 400/428 时保留对应 HTTP 错误，不把所有 400 归因为握手问题，不自动降级或重放；需要会话恢复时由宿主通信实现处理。`x-sud-encrypt-request: true` 不等于完成会话握手。包 `secret` 只用于包加密。

默认 transport 用令牌指纹作保守身份隔离，不持久化令牌。它不能证明刷新后的令牌属于同一账号，因此令牌变化后拒绝恢复；需要跨刷新恢复的宿主应提供上述稳定账号适配器。构建自动接续的上传阶段通过内存传递 transport，生命周期结束即释放。

`/api/game/web/package/bridge` 的 GET 逻辑及调用方保持现状，不迁移到 V2，也不由上传恢复流程再次调用。

### 补签与恢复边界

- 首签发送前保存标记，收到 ID 后先保存 ID，再处理签名。首签回执丢失且未取得 ID 时停止，不能自动重发；只有明确的 48014 允许同一材料有限重试。
- 有 ID 的恢复先查 `/status`。分片在未受理时查 `/part/progress`，只补缺片；URL 缺失或临近过期时，用原片号和 MD5 调 `/upload-url/refresh`。补签返回子集/空集时重新对账。
- 整包 PUT 结果不明时提交核验，不盲目覆盖；分片结果不明时先对账。HTTP 403 本身不视为签名过期。
- 超过上传截止时间禁止 PUT/补签；仍在确认窗口且已传齐时允许 complete。受理后仅轮询，未知状态停止；只有 SUCCEEDED 且结果绑定一致才报告成功。
- 每次本地执行最多轮询 15 分钟、300 次；网络恢复有次数上限，未完成可使用原引用再次上传。服务端状态不会因本地取消而被伪造为 CANCELLED。
- 锁文件使用排他创建。进程崩溃留下 `upload.lock` 时，需确认无上传进程后手动删除该锁；本版不自动抢占陈旧锁。
- 密文保留供核验/恢复，本版不自动清理历史材料；清理前需确认相关上传已结束。记录不保存密钥、令牌、预签名 URL 或请求头。

### 验证

自动测试入口：`node --test workflow/test/web-upload-v2.test.cjs workflow/test/web-mobile-restore.test.cjs`。覆盖 ZIP 阈值、加密布局、CRC64、整包/分片、缺片补签、回执丢失、首签重放防护、账号绑定、截止时间、取消与构建阶段 transport 交接。

初版验证结果：18 项专项测试及 `npm run build` 通过（13 项声明测试，更新 1 项 builder 声明快照）。请求头与 SUDV2 对齐后，专项测试增加到 20 项，并重新执行 TypeScript 编译和声明生成/快照校验。新增公开 transport API 和 `uploadBaseUrl` 的类型快照随代码提交。

请求函数结构进一步与 SUDV2 对齐后，21 项专项测试通过，新增 HTTP/业务错误分层、Retry-After、JSON 格式及请求不自动重放的覆盖；TypeScript 编译通过。

仍需真实环境验证：Pink 握手适配器、COS 签名头与 CRC64 对账、九态自动登记及 PinK UI 的状态呈现。测试不向真实服务端创建/登记游戏包。

## 1. 依据、范围与上线条件

- 协议来源：[Web 游戏包上传与登记 · 客户端目标协议](https://docmost.sud.center/share/29w9tmn1fr/p/web-zwz8l8KYy2)，正文标题为“Web 游戏包直传与登记 · 客户端协议 V2”。
- 本次核对：2026-12-30；远端文档最后更新时间为 `2026-12-30T02:16:17.987Z`，北京时间 10:16:17。
- 代码基线：`fix/restore-web-mobile-main-20261230`，实施前 HEAD `05967e43`。该分支没有自定义 view/editor hook，实际实现范围见第 0 节。
- 本文中的“协议要求”来自上述文档；新模块名、存储目录、进度策略和实施分组是本方案的建议，不是服务端现有接口。
- V2 首期仅切换 Web Mobile。公共模块按平台参数实现，但 Web Desktop 不在未联调时自动切换；SP 保持独立编号、密文与任务记录。
- 协议明确提示服务端相关分支仍可能返回七态。正式发布以九态协议为准，不能仅凭接口路径存在就认定环境已升级。
- 登记成功不等于审核通过或正式发布；本期不实现上架/正式发布，也不增加手动登记 API。

交付前必须确认三项依赖：业务通信适配器支持 Pink 会话加密；服务端六接口及九态已部署并开启自动登记；PinK 能区分“停止本地操作”和“服务端任务取消”。这三项均需联调，不能用本地 mock 通过代替。

## 2. 当前实现与目标差异

本次明确保留 `/api/game/web/package/bridge` 的既有逻辑：接口路径、GET 方法、环境与鉴权解析、返回值处理和调用时机均不因 V2 上传改造而改变；它不属于 V2 六接口，具体约束见 5.0 节。

以下路径均相对仓库根目录。

| 当前位置 | 已核对的现状 | 本次改动 |
| --- | --- | --- |
| `src/core/builder/platforms/web-mobile/src/view/build-config-host.ts` | 其他历史分支有此文件，当前分支没有 | 宿主接入时只准备账号/环境和现有 Bridge，V2 取号已归构建进程负责，不传输 `secret` |
| `web-mobile/src/view/build-config.tsx` | 当前分支没有自定义游戏选择器 | 后续 UI 接入时选游戏只保存 ID，不领取编号；显示当前构建记录的编号和上传状态 |
| `web-mobile/src/hooks.ts` | `onAfterInit` 设置 `generateCompileConfig=false`；构建后写 settings、预览 URL；上传转发旧公共上传器 | 配置已启用上传的任务生成脱敏构建记录；构建开始取上下文，构建末尾冻结 ZIP/密文；上传阶段调用 V2 服务 |
| `web-common/upload.ts` | 上传时重新 ZIP，随机生成 16 字节密钥，使用 AES-128-GCM；向 `/api/game/web/package/upload` 发送 multipart/form-data，包括 `secret` 和 `terminal` | Mobile 改用服务端上下文、AES-256-GCM、COS PUT、提交及状态查询；密钥不再作为上传参数 |
| `web-common/upload.ts` | `uploadPackageWithRetry` 对网络/429/5xx 统一重发；`onBeforeUpload` 打印完整 options | 按端点和任务状态决定重试；禁止打印凭据、上下文和签名 URL |
| `web-common/utils.ts` | 生成 Bridge token，注入到 HTML，并写回平台 options | 保留注入顺序；固定本次产物的 token/hash，恢复上传时不得重新生成 |
| `web-common/publish.ts` | 占位实现，无真实发布请求却可写成功结果 | Mobile 不走此占位流程，不增加 publish 阶段；自动登记由 `/complete` 触发 |
| `web-mobile/src/config.ts`、`src/type.ts` | 包含旧 `encryptKey` 默认值/校验，`codeVersion` 允许数字；上传按钮使用 publish 文案 | 移除 Mobile 包上传的旧密钥设置，编号收紧为字符串；文案明确“上传并登记” |
| `src/core/builder/index.ts` | 必须读取构建配置的阶段，从 `cocos.compile.config.json` 载入后再合并运行参数 | 保留此行为，解决 Mobile 当前不写配置的问题；不能为了绕过缺文件把 upload 改成 `requiredBuildOptions=false` |

注意：当前旧上传器实际随机生成密钥，配置中的 `encryptKey` 并未被它用于包加密。不能只把配置字段长度改成 64，就声称实现了 V2。

## 3. 文件划分与接入位置

公共部分建议新增到 `src/core/builder/platforms/web-common/direct-upload/`，避免覆盖其他平台仍在使用的旧逻辑。

| 文件/模块 | 具体职责与交付内容 |
| --- | --- |
| `types.ts`（新增） | 六接口的精确请求/响应类型、正整数 ID 字符串、签名模式、九态快照、错误动作；对账数字状态单独定义 |
| `client.ts`（新增） | 通过注入的业务 transport 调用六接口；白名单组装请求；校验 HTTP、`ret_code`、返回结构；不自动重放首签 |
| `package.ts`（新增） | ZIP 目录校验、流式加密、完整文件和分片摘要、冻结分片清单；只使用既有可靠密码库和 Node crypto |
| `runtime.ts`（新增） | 构建任务内存上下文；按任务实例隔离密钥，防止并发/联合构建串号；完成、失败、取消统一释放 |
| `store.ts`（新增） | 原子保存准备记录/任务 ID/快照；校验账号、环境和产物绑定；单任务互斥与恢复读取 |
| `cos.ts`（新增） | 按签名头和指定字节范围 PUT；有界并发、可取消；只处理 COS HTTP 响应 |
| `state.ts`（新增） | 任务状态到客户端动作的映射；七态联调适配、未知状态处理、错误恢复决策 |
| `service.ts`（新增） | 编排首签、直传、对账、重签、complete/status；只启动一条轮询链 |
| `web-mobile/src/hooks.ts`（修改） | 接入构建准备/产物冻结/上传服务；保持预览 URL 与普通渲染配置 |
| `web-mobile/src/view/build-config-host.ts`（修改） | 移除旧取号调用；准备运行期凭据/环境；不在任意 `preStageHook` 中取号或加密 |
| `web-mobile/src/view/build-config.tsx`（修改） | 游戏选择去副作用；展示记录、进度、终态、恢复操作；支持过期响应丢弃 |
| `web-mobile/src/config.ts`、`src/type.ts`、`i18n/{en,zh}.js`（修改） | 配置及文案迁移；公开类型同步；移除旧包密钥校验，不影响脚本加密选项 |
| `web-common/upload.ts`（修改或保留） | 可保留 legacy 导出供旧平台使用；Mobile hooks 直接调用新服务，禁止发生错误后自动回退旧接口 |
| `web-common/utils.ts`（小范围修改） | 允许取得本次注入后的 token hash，确保只对最终 HTML 对应的 token 计算；兼容旧调用者 |
| `src/core/builder/worker/builder/index.ts`、`manager/task-base.ts`（按需要修改） | 验证生命周期清理和编译配置序列化边界；仅在现有钩子不能保证 finally 清理时补最小通用机制 |
| `packages/cocos-cli-types/__tests__/__snapshots__/dts-snapshot.test.ts.snap` | 生成公开类型后审阅快照，只接受本次接口变化 |

view 的源码和打包存在不代表当前 PinK 已支持自定义 view RPC。此前核对的宿主明确拒绝 `kind: view` 调用。首期可使用 Schema 表单填写 `appid`；完整游戏下拉选择和恢复操作界面需要 PinK 配套接入，不能把恢复源码视为 UI 验收完成。

## 4. 构建与上传生命周期

### 4.1 一次完整构建

建议新增本地构建选项 `uploadEnabled: boolean`，默认 false，界面显示“准备上传到 OpenPaaS”。它不是服务端请求字段，不得透传给六接口。用户选择该项或明确执行“构建并上传”时开启；普通构建不读取旧 appid 自动开启。开启后 appid/versionName 必填；关闭时跳过 V2 上下文领取和上传材料准备，保留普通 Web 构建与预览。该开关不改变既有 Bridge 获取及 `injectBridgeScripts()` 的调用条件、时机和注入顺序。若普通构建结束后才决定上传，提示重新执行启用上传的构建，避免后台擅自修改已经构建的产物。

1. 确定游戏 ID、`type=web-mobile`、业务版本、入口、账号身份及环境；没有明确上传目标的本地预览不得自动取号。是否启用上传由显式任务意图决定，不能仅凭历史残留 appid 推断。
2. 在实际构建进程的 `onBeforeBuild` 入口校验参数并调用 `/context`。UI 选游戏、切面板、重复刷新 Schema 不得触发取号。
3. 将 `secret` 解码后的 Buffer 放入该任务的运行期内存对象；只把 `code_version`、策略和本地准备记录 ID 写入可序列化数据。不要将完整上下文从扩展宿主经 options/RPC 传递。
4. 正常构建并注入 Bridge。保留本次 token，计算 `web_token_hash`，最终 ZIP 必须包含与该 hash 对应的 HTML。
5. `onAfterBuild` 在 settings 等最终发布文件写完后，创建 ZIP、加密文件和摘要，写入准备记录；保留原有 `custom.previewUrl`，采用合并而非整体覆盖 `custom`。
6. 写构建配置时启用 `generateCompileConfig`，仅保存后续上传所需的脱敏选项和准备记录引用。编译配置、任务元数据、密文均不能进入待上传 ZIP。若公共 postBuild 才写配置，仍需显式过滤旧配置文件，防止第二次构建把旧文件打包。
7. 无论成功、失败、取消都执行清理。使用 Buffer 后尽可能清零并解除引用；不宣称 JavaScript 字符串能被保证擦除。密钥不得出现在异常文本、调试日志或构建结果中。
8. 若用户未确认上传，只保留准备记录与密文；不调用 `/upload-url`，此时没有服务端上传任务。

实施前必须用测试验证钩子确实在同一构建进程共享运行期对象，以及失败/取消的清理路径。不能用模块级单一 `currentSecret`；不能直接复用平台授权密钥 `platform-key` 作为游戏包密钥，两者职责不同。

### 4.2 单独上传已有构建

1. upload 保持需要构建配置。读取准备记录，校验账号、环境、游戏、目标、编号、密文大小和摘要。
2. 若已经有 `upload_package_id`，第一步调用 `/status`，绝不重新首签。
3. 若尚未建单且密文完整，经用户确认后调用 `/upload-url`。只接受与原构建材料绑定的编号/策略。
4. 若缺少准备记录、密文丢失或上下文明确失效，提示重新构建/准备；不能使用新编号搭配旧密文，也不能继续使用旧 `/api/game/package/context` 的编号。
5. 一个构建编号只能绑定一个任务。重复点击上传通过本地互斥及持久化的“首签已发出”标记拦截；该标记是客户端恢复标记，不是额外的服务端状态。

### 4.3 正常时序

```mermaid
sequenceDiagram
    participant UI as PinK或CLI
    participant B as Mobile构建进程
    participant API as Pink业务API
    participant COS as 对象存储
    UI->>B: 构建指定游戏的Web Mobile
    B->>API: POST /context (game_id,type)
    API-->>B: code_version、secret、上传策略
    B->>B: 构建、Bridge注入、ZIP、加密、摘要
    B-->>UI: 准备记录ID（不含secret）
    UI->>B: 确认上传
    B->>API: POST /upload-url
    API-->>B: upload_package_id、签名、截止时间
    B->>COS: PUT整包或所有分片
    COS-->>B: HTTP上传回执
    B->>API: POST /complete (upload_package_id)
    API-->>B: CONFIRMING
    loop 按retry_after_ms查询
        B->>API: POST /status
        API-->>B: 当前任务快照
    end
    B-->>UI: 登记结果或需要人工处理的终态
```

## 5. API 与字段映射

六个业务接口统一 `POST /api/game/web/package/v2/direct{path}`，参数只放 JSON 请求体。COS 使用响应中的完整 URL，不拼业务前缀。

### 5.0 Bridge 接口保留现有逻辑

以上统一 POST/JSON 约定仅适用于 V2 六接口，不适用于既有 Bridge 接口。

- 继续调用 `GET /api/game/web/package/bridge`，业务域名、环境选择和访问令牌沿用既有解析逻辑。
- 保留既有请求头 `x-sud-at`、`x-sud-encrypt-request: true`，不套用 V2 六接口的 POST 请求体或改为 `/v2/direct` 路径。此处仅描述 Bridge 的现有行为，不代表 V2 会话加密 transport 已完成。
- 保留 HTTP 状态、JSON 解析、`ret_code` 和非空 `data.link` 的校验及既有错误处理；返回的 link 继续作为 `bridgeLink` 使用。
- 保留现有调用入口、调用时机以及 HTML 中 token/Bridge 脚本的注入顺序；移除旧 `/api/game/package/context` 取号逻辑时，不连带移除或重写 Bridge 获取逻辑。
- V2 的 `metadata.web_token_hash` 复用本次最终 HTML 对应 token 的 SHA-256 HEX 值；恢复上传不重新获取/注入 Bridge 或生成 token，不改变已冻结产物。

当前分支不包含 `web-mobile/src/view/build-config-host.ts`，以上请求行为按 `fix/restore-web-openpaas-on-editor-beta3` 分支中的 `getOpenPaasWebPackageBridge()` 实现核对。后续恢复或接入该入口时沿用此实现，不将本文要求视为当前分支已具备该调用入口。

### 5.1 公共类型与通信

- `game_id`、`code_version`、`upload_package_id`、`package_id`：十进制正整数字符串，无前导零，最大 `9223372036854775807`。校验可用 BigInt，传输/存储保持 string；禁止先用 Number 再转回字符串。
- `policy_version`、`metadata.version`：string。`file_size`、`part_count`、`part_number`：JSON integer。缺失字段不能被当作零或空字符串。
- MD5 是 32 位 HEX（大小写均可）；CRC64 为 0..18446744073709551615 的十进制字符串，除零外不允许前导零。显式 content_type 为含斜线的 1–128 个可见 ASCII 字符且无空格。
- 请求使用 `Content-Type: application/json` 与 `x-sud-at`。强制通信加密时复用 Pink 会话协议、`x-sud-key-id`、`x-sud-device-id` 等封装；简单添加 `x-sud-encrypt-request:true` 不代表完成该协议。
- 客户端分两层：业务 transport 负责鉴权、会话加解包；V2 client 处理解包后的业务 JSON。COS transport 完全独立，不附带登录令牌、设备标识和会话密钥。
- 当前已读代码未找到可直接调用的完整 Pink 加密 transport。实施第一步确认宿主或共享 SDK 的正式调用方式，定义可注入适配器并验证独立 CLI 场景，不能虚构现有 `pink.*` API。
- 同一任务恢复必须使用创建任务的账号及环境；登录恢复后先验证账号，不可默默换账号继续操作。
- 响应先检查 HTTP，再检查 `ret_code`。成功 envelope 为 `{ret_code:0,ret_msg,data}`；失败 `data` 可缺失/null。401、400、428 的处理不能绕过端点重放规则。

### 5.2 `/context`

请求只有 `game_id: string`、`type: 'web-mobile'`，均必填。

成功 `data` 必含：`code_version`、`secret`、`policy_version`、`max_file_size_bytes`、`upload_config.chunk_threshold`、`upload_config.chunk_size`、`multipart_checksum`。

`max_file_size_bytes`（客户端字段 `maxFileSizeBytes`）用于限制加密前 ZIP 文件的实际字节数。ZIP 大小超过该值时停止上传准备，返回“ZIP 文件大小超过允许阈值（实际：{zipSizeBytes} 字节，上限：{maxFileSizeBytes} 字节）”；等于上限允许继续。此限制与分片阈值独立，不能通过分片上传绕过 ZIP 大小限制。

响应 secret 必须是 64 位 HEX，解码为 32 字节。响应丢失可以重新领取，允许跳号。不要根据本地推测的上下文 TTL 自行判断有效期；服务端校验结果为准。

### 5.3 `/upload-url`

| 请求字段 | 来源与约束 |
| --- | --- |
| `game_id`、`type` | 与上下文一致；Mobile 固定 `web-mobile` |
| `code_version`、`policy_version` | 本次上下文原值 |
| `mode` | 可选；建议显式传 `presigned_put` 或 `presigned_multipart`，必须符合策略 |
| `file.name` | 可选，非空白且不超过 255 字符，默认由服务端生成 |
| `file.file_size` | 完整密文长度（ZIP 大小 + 28 字节），必须大于 28；`maxFileSizeBytes` 校验加密前 ZIP，不直接与此字段比较 |
| `file.content_type` | 可选，默认 `application/octet-stream` |
| `file.checksum` | 必填 `{algorithm,encoding,value}`；整包 MD5/HEX，分片按 `multipart_checksum` 选择 MD5/HEX 或 CRC64_ECMA/DECIMAL |
| `file.parts` | 分片必填完整清单：`[{part_number,md5}]`；片号连续覆盖 1..N；整包禁止发送 |
| `file.part_count` | 分片可选但建议发送；整包禁止发送 |
| `metadata.version` | `versionName`，非空白，最多 128 字符 |
| `metadata.web_token_hash` | 本次构建产物的 Bridge token hash，非空白，最多 127 字符 |
| `metadata.plain_md5` | 原始 ZIP 字节的 MD5，32 位 HEX |
| `metadata.entry_path` | ZIP 根目录下入口，默认 index.html，最多 240 字符；匹配协议路径规则 |

沿用当前 Bridge token 的 SHA-256 HEX 格式填写 `metadata.web_token_hash`，联调验证其与最终 HTML 中的 token 一致。`/api/game/web/package/bridge` 按 5.0 节保留既有实现，不属于本次 V2 接口迁移范围。

成功响应公共字段：`upload_package_id`、`mode`、`upload_deadline`、`confirm_deadline`。整包另有 `upload_url`、`upload_headers`、`url_expires_at`；分片另有 `chunk_size`、`part_count`、`part_urls[]`，每项包含 `part_number`、`upload_url`、`upload_headers`、`url_expires_at`。

首签不得带 `upload_package_id`、顶层 `parts`、`secret`、旧 `terminal` 或旧 FormData。业务 version 不是 code_version；不要从游戏列表缓存取得本次构建编号。

### 5.4 `/upload-url/refresh`

- 整包请求：仅 `{upload_package_id}`。
- 分片请求：`{upload_package_id, parts:[{part_number,md5}]}`，parts 为原清单非空子集，MD5 必须与首签一致。
- 禁止携带首签的 game/type/code/policy/file/metadata/mode。
- 返回字段与首签一致，两个任务截止时间不延长；替换相应凭证的 URL、请求头和到期时间。
- 分片返回只包含本次请求且仍缺的片；允许空 `part_urls`。空数组只证明本次请求涉及的片已存在，不证明其他片也已齐。

### 5.5 `/part/progress`

请求仅 `{upload_package_id}`，只用于未受理的分片任务且早于确认截止时间。

成功 `data`：`upload_package_id`、数字 `state=1`、`part_count`、`uploaded_parts:[{part_number,etag}]`、`missing_parts:number[]`。两个数组升序；是否齐全只看 missing_parts。ETag 按返回值保留，但补签仍使用原 MD5，不把 ETag 发给 complete。

### 5.6 `/complete` 和 `/status`

两个请求都只有 `{upload_package_id}`。complete 不接受分片清单、ETag、metadata；重复提交已受理任务返回当前快照。status 只读，不负责启动后台工作。

共用 `data`：

| 字段 | 返回条件 |
| --- | --- |
| `upload_package_id`、`state` | 始终，state 是九种字符串状态之一 |
| `next_action` | 需要客户端继续操作时：UPLOAD / POLL_STATUS / REINIT |
| `retry_after_ms` | 轮询间隔，毫秒，优先采用实际回包 |
| `error_code`、`error_message` | 三类失败或登记结果未知时 |
| `result` | 仅 SUCCEEDED；必含字符串 package_id、game_id、code_version、type、version |

业务成功只认 `state=SUCCEEDED` 且 package_id 为合法正数 ID，并校验 result 与本地任务绑定信息一致。不能把 ret_code=0、COS 200 或 complete 已受理显示为“登记成功”。

## 6. ZIP、密文和 COS 上传

1. 原始 ZIP 必须使用普通目录/文件和 Store/Deflate，拒绝符号链接（使用 lstat，不沿用当前 stat 跟随链接）、绝对路径、空段/点段、反斜线、冒号、控制字符及 NFC 归一化重复路径。
2. 按协议检查：条目总数含目录最多 4096，含隐式父目录的目录数最多 4096，解压文件总大小最多 512 MiB；条目名最多 480 字符；含发布前缀的对象键最多 1024 UTF-8 字节。服务端发布前缀不明时不能声称客户端已完成该完整检查，需由服务端最终校验。
3. `entry_path` 匹配 `^([a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+[.]html?$`，且 ZIP 内必须存在，大小写一致。禁止默默将非法路径修正成另一个路径。
4. ZIP 生成后、加密前，校验实际字节数 `zipSizeBytes <= maxFileSizeBytes`。超过上限立即返回 ZIP 超限错误，不继续加密、首签或 PUT；不能通过切换分片模式绕过。校验通过后，使用上下文提供的 32 字节密钥和新的随机 12 字节 IV，对整个 ZIP 做一次 AES-256-GCM 加密，无 AAD，16 字节认证标签。输出为 `IV || ciphertext || tag`，完整文件比 ZIP 多 28 字节。分片不是逐片独立加密。
5. `plain_md5` 对 ZIP 原始字节计算；file.checksum 对完整上传文件（含 IV/tag）计算。完整长度严格大于 threshold 才分片。策略值以回包为准，不硬编码示例的 20 MiB/8 MiB/256 MiB。
6. 分片数为 `ceil(file_size/chunk_size)`，第 n 片范围从 `(n-1)*chunk_size` 开始，末片长度取剩余值。每片独立计算原始字节 MD5；CRC64 使用 COS 兼容实现并以互操作向量验收，不能因精度丢失经过 JS Number。
7. PUT 发送原始二进制，不使用 JSON/FormData。使用签名返回的 Content-MD5 Base64 值和其他请求头；Content-Length 必须是实际字节数。签名 URL 查询参数不能重排/删改。
8. 当前实现并发上限为 3（客户端策略，不是协议常量；尚未暴露配置项）；进度展示应按不同成功片号的实际长度累计，重传不重复计数。单个 HTTP 流的“已发送字节”不能当作已确认持久化。
9. 每次 PUT 前检查该凭证的 url_expires_at 及上传窗口；403 不能一律认定过期。整包回执丢失/禁止覆盖冲突时走确认核验，不盲目覆盖重传。
10. ZIP、加密、摘要和整包 PUT 使用流式处理；分片 PUT 异步读取整片 Buffer，通过最多 3 个工作槽限制同时读取及上传的片数。分片缓冲大小取决于服务端 chunk_size，实际内存峰值还需计入 HTTP 缓冲。首签后不重新生成 ZIP。

## 7. 持久化、任务结果与清理

建议使用项目本地缓存 `temp/web-upload-v2/<build-id>/` 保存准备文件，避免放在最终 Web 输出目录内。路径是本方案约定，实施时复用项目路径解析设施；不能接受记录里任意绝对路径并执行清理。

| 内容 | 是否落盘 | 说明 |
| --- | --- | --- |
| secret、会话密钥、访问令牌、上下文原始响应 | 否 | 只在必要的运行期持有，退出后重新认证；不通过 options 持久化 |
| 签名 URL、签名请求头 | 首期不落盘 | 保存在内存；恢复后按原任务对账/重签 |
| game/type/code/policy/version、环境、账号标识 | 是 | 与准备记录绑定；账号标识不使用原始 token |
| ZIP/密文路径、文件长度、完整摘要、每片边界/MD5、entry_path | 是 | 密文生成完并校验成功后原子提交记录；发布文件清单/指纹也保存以检测产物变化 |
| web_token_hash | 是，禁止日志 | 上传所需的元数据，存本地私有记录，不写公开构建结果 |
| upload_package_id、两个截止时间、最后任务快照 | 是 | 首签响应取得 ID 后立即保存，随后才启动 PUT |
| 本地发送标记/操作代次 | 是 | 区分“尚未发首签”和“已发送但结果不明”；用于恢复及丢弃迟到回包 |

准备记录建议字段：schemaVersion、protocolVersion=2、buildId、accountId、environment、apiBaseIdentity、gameId、type、codeVersion、policyVersion、metadata、cipherFile、checksum、parts、mode、uploadPackageId、uploadDeadline、confirmDeadline、lastSnapshot、clientOperation、generation。没有服务端 ID 时不要构造假的 WAIT_UPLOAD 快照；本地准备阶段与服务端 state 分开建模。

使用临时文件加原子替换保存；对同一 buildId/session 加互斥。首次网络响应可能在落盘前丢失，因此“已发送首签但无 ID”的恢复必须按结果未知处理，不能靠简单的文件不存在就自动重发。

`cocos.compile.config.json` 只存构建选项及准备记录引用。需要审阅 `getCompileConfigOptions()`、任务队列序列化和所有 options 日志；隐藏 Schema 字段不代表不会被持久化。旧 `accessToken` 输入可作为运行时兼容入口，但必须在持久化之前剔除。

`buildExitRes.custom.upload` 建议保留现有消费字段 `pending/success/packageId`，新增 `uploadPackageId/state/errorCode/errorMessage/nextAction/retryAfterMs/type/codeVersion/version`。这些是客户端 camelCase 字段；请求 DTO 仍是 snake_case。仅 SUCCEEDED 填 success=true/packageId；REGISTRATION_UNKNOWN 单独表达“结果未知”，不能映射成可自动重试的普通失败。

本期 upload 正常执行保持轮询直到服务端终态，避免 CLI stage 已结束却显示成功。网络中断或用户停止时，保存当前快照并结束本地执行；不得伪造服务端 CANCELLED/REGISTRATION_UNKNOWN。重新进入时走显式“恢复查询/继续上传”入口；PinK 如需后台持续查询，另行接入任务中心，不能启动无人管理的后台 Promise。

清理规则：CONFIRMING 保留密文；进入 PROCESSING 及其后续状态，可清理密文但保留 ID/回执。未建单准备记录仅在用户丢弃或明确重建时清理；上传失败/状态不明时先保存诊断记录，不能删除唯一恢复材料。重建用新 buildId，旧记录不覆盖。

## 8. 状态、恢复与重试

### 8.1 状态动作表

| state | 客户端动作 |
| --- | --- |
| WAIT_UPLOAD | 按 UPLOAD 恢复；根据上传/确认窗口决定继续 PUT、对账或提交 |
| CONFIRMING | 停止 PUT/重签/对账，只轮询；保留密文 |
| PROCESSING | 只轮询；文件已交付，可释放本地密文 |
| SUCCEEDED | 校验 result，保存 packageId，停止轮询 |
| UPLOAD_FAILED | 停止轮询；仅明确缺文件/缺片且 next_action=REINIT 时提供重新构建入口 |
| PROCESSING_FAILED | 展示包处理原因，保留 ID，不自动重建 |
| REGISTRATION_FAILED | 展示登记拒绝或版本冲突，保留 ID，不自动登记/重建 |
| REGISTRATION_UNKNOWN | 告知可能已登记，停止轮询、保留 ID 排查，不推测 packageId |
| CANCELLED | 已由服务端取消；按 REINIT 经用户确认后开始新任务 |

未知 state：保留完整非敏感快照并提示版本不匹配，停止自动驱动，不据此提交或重建。业务错误消息只展示，不参与程序分支。

轮询按 retry_after_ms；缺失时建议 2 秒逐步退避到 10 秒并加抖动。只允许一条串行轮询链，补传、取消或新操作时递增 generation，忽略旧请求回包，防止 WAIT_UPLOAD 覆盖终态。客户端等待时间不能作为任务失败判据。

### 8.2 恢复矩阵

| 场景 | 处理 |
| --- | --- |
| context 响应丢失 | 可重新取号；新材料必须重新构建/加密，不和旧密文混用 |
| 首签超时/5xx且无 upload_package_id | 不自动重放；可能已建单。需继续时重新获取上下文并构建新材料，旧任务等待到期 |
| 首签明确 48014 | 确认未建单，按 retry_after_ms 加抖动后复用原材料重试；如再收到上下文过期则重建 |
| 已有 ID 后重启/网络恢复 | 先 status；需要上传时再检查密文和窗口，不直接重新首签 |
| 分片 PUT 回执丢失 | 未受理且在确认窗口内调用 progress；仍在上传窗口才补签/补传缺片 |
| refresh 超时或 RETRY_BIND | 保留原 ID，退避；分片先对账，仍可上传时用原清单重签 |
| upload_deadline 已到、confirm_deadline 未到 | 停止 PUT/重签；可对账。已齐或回执不明时可提交，明确缺片则不提交 |
| complete 回执丢失 | 先 status；只有 WAIT_UPLOAD+UPLOAD、文件已传完且未过确认截止时才重放 complete |
| 已受理后到确认截止 | 仍查 status，不能按客户端时钟重建；后台可能继续核验 |
| 本地密文丢失 | 有 ID 先查状态；已交付继续查询，仍需传输则经恢复规则决定是否新建 |
| 用户停止 | abort 本地 PUT/等待/轮询，阻止迟到回调首签或提交；不发送不存在的取消 API，不声明服务端已取消 |
| 登记中网络失败 | 保留原 ID，恢复后 status；不能本地判定 REGISTRATION_UNKNOWN |

### 8.3 业务错误

错误 `data` 可包含 `next_action`、`retryable`、`retry_after_ms`。next_action 的错误枚举为 STOP / RETRY_UPLOAD_URL / POLL_STATUS / REINIT。retryable=false 并不意味着不能查询，而是不应原样重发该请求。

| ret_code | 处理要点 |
| --- | --- |
| 3000 | 权限、账号/目标不符，停止自动重试 |
| 48001 / 48002 / 48004 | 功能禁用、文件过大或参数错误；修正条件，不循环重试 |
| 48005 | 策略过期，重新领取上下文并准备文件 |
| 48006 | UPLOAD_CLOSED 按 POLL_STATUS；PART_PLAN_CONFLICT 按 STOP。不可只看数字错误码 |
| 48008 | 上下文过期/编号绑定；已有 ID 优先恢复原任务，需要新建才取新编号 |
| 48009 | 重签过上传截止按 STOP；对账过确认截止可能按 REINIT；以实际动作及原任务状态为准 |
| 48011 | 分片存储信息异常，停止补传并保留 ID |
| 48012 | status/progress 可退避；首签结果未知不得盲重发；RETRY_BIND 按原任务重签规则 |
| 48014 | 新建限流，文档当前返回 30000ms，以回包为准；已有任务操作继续可用 |

`CONFIRM_RESULT_UNKNOWN` 是 UPLOAD_FAILED 的原因，表示文件未核实且未交付，不同于登记结果未知；两者都不能自动重建。`SOURCE_SIZE_MISMATCH` 等原因可能发生在不同阶段，阶段以 state 为准。

## 9. 版本与 UI 迁移

- 默认按九态解析。七态联调必须显式指定兼容模式，仅对 PROCESSING_FAILED 下的 REGISTRATION_REJECTED/REGISTRATION_CONFLICT/REGISTRATION_RESULT_UNKNOWN 做展示分类，并保留原始 serverState。不得将未知原因猜成具体阶段。
- 不自动探测后降级到旧上传协议；旧任务 ID 不当作 V2 upload_package_id。切换前处理完旧版本在途任务，之后重新取号。
- Web Mobile 按钮文案由“发布”改为“上传并登记”；提示登记不等于发布。删除手动登记或重复 publish 的关联流程。
- 面板只管理用户输入与状态，不承担密钥、文件读取和 COS PUT。恢复操作必须由后端服务校验，不相信 UI 提交的任意本地文件路径。
- 独立 CLI 与 PinK 共用 service/state/store；差异只在凭据和业务 transport 获取方式。当前编辑器 preStageHook 不提供可靠 stageName，不能把取号或首签放在该钩子里。
- 联合构建分别绑定 web-mobile/web-desktop/SP，不能复用 codeVersion/密钥/会话。其他目标是否能同时保留开发包需要另按服务端替换规则联调。

## 10. 实施顺序与验收

| 阶段 | 实施项 | 完成条件 |
| --- | --- | --- |
| P0：接入合同 | 确认 transport、账号身份、业务域名、Bridge hash、服务端状态版本与 PinK 展示能力 | 在测试环境完成 context/status 的正确鉴权调用；明确哪些 UI 需宿主配套 |
| P1：构建材料 | 类型、runtime/store、ZIP 校验、加密和摘要、Mobile 构建钩子、脱敏编译配置 | 构建后有可恢复密文与记录，无首签；失败/取消不遗留密钥 |
| P2：整包链路 | 六接口 client、整包 COS、complete/status、任务结果与文案 | 小包成功得到有效 packageId，退出后可查询原任务 |
| P3：分片和恢复 | 分片调度、progress/refresh、逐片过期、窗口/重复操作控制 | 中断后只补缺片，无重复建单、无重复累计进度 |
| P4：异常与 UI | 首签未知、提交未知、取消、限流、九态/七态、宿主配套 | 所有终态和恢复决策可通过自动化验证，UI 不误报成功 |
| P5：发布验证 | 类型生成、NLS、打包、真实环境整包/分片、独立 CLI/联合构建 | 文档与接口实测一致；再切换生产 Mobile，Desktop 另行验收 |

建议新测试目录：`src/core/builder/platforms/web-common/direct-upload/test/`，按 client/package/state/store/cos/service 分组；保留并更新 `workflow/test/web-mobile-restore.test.cjs`，旧“preBuildHook 调旧 context”断言必须删除，改为“不在宿主领取密钥/上下文”。

| 必测场景 | 验收断言 |
| --- | --- |
| 大整数、非法 type、额外顶层字段 | 正确保留 ID，拒绝越界/数字 ID；Mobile 始终发送 web-mobile |
| 加密互操作 | 既定测试密钥/IV 下与标准库互操作；完整输出长度 +28，标签/摘要一致；不开发自定义密码算法 |
| ZIP 大小上限 | ZIP 等于 maxFileSizeBytes 允许继续；超过一字节返回含实际大小和上限的错误，不加密、不首签、不 PUT；不将加密附加的 28 字节计入 ZIP 限额 |
| 分片阈值边界与末片 | 完整加密文件等于 chunk_threshold 走整包；大一字节走分片；末片长度和 Content-Length 正确 |
| 首签与补签清单 | 首签覆盖全部片；补签非空子集；部分/空签名响应按协议处理 |
| 403 与过期 | 区分签名过期、请求头错误及权限错误，不循环重签 |
| 首签响应丢失/崩溃 | 不自动重复首签；落盘前后均有恢复路径；明确 48014 才复用材料自动重试 |
| complete 回执丢失 | 先查 status，不创建新任务；已受理只轮询 |
| 九态与未知状态 | ret_code=0 不等于任务成功；未知状态保留回包并停止自动动作 |
| 登记结果未知 | 不自动取号、不重传、不猜 packageId；重新打开 IDE 仍不自动重建 |
| 上传/确认截止 | 到上传截止停 PUT；宽限期可对账/确认；已受理到点不由客户端取消 |
| 账号切换/联合构建 | 不跨账号恢复，不跨环境/目标复用编号、密文、会话 |
| 并发及取消 | 同一任务仅一条上传/轮询链，取消后迟到回调不提交；后端快照不被旧回包覆盖 |
| 本地记录与日志 | secret、token、签名 URL/头、web_token_hash 不出现在日志/公开结果；密钥和访问令牌不落盘 |
| ZIP 与产物一致性 | 拒绝符号链接/路径违规，排除配置与缓存；首签后不重打包；Bridge hash 与 HTML 对应 |
| Bridge 接口回归 | 保持 GET 路径、既有请求头、环境解析、`data.link` 校验及错误处理；V2 context 迁移和 uploadEnabled 不改变 Bridge 调用时机与注入顺序 |
| 普通预览回归 | 未启用上传时不取号、不建单，预览 URL、WebGPU、横竖屏和远程资源配置正常 |
| 整包内存与取消清理 | 大包有界内存；构建异常及取消都释放运行期密钥；进程重启不会读取旧 secret |

已有仓库验证命令可继续使用：TypeScript 主工程检查、Mobile view 类型检查和打包、构建阶段/Schema 回归、DTS 生成与兼容性快照。新增 V2 测试使用本地 HTTP stub 和临时目录，真实联调使用专用测试游戏，不将生产上传作为自动测试副作用。

实施交付需记录：服务端版本和九态支持情况、独立 CLI/PinK 各自使用的 transport、整包及分片真实回执、恢复与取消结果，以及仍需宿主处理的 UI 能力。上述未验证项应明确列为限制，不能用“构建通过”概括为全链路完成。
