# web-mobile 接口说明

核对日期：2026-12-18。

本文基于本地 cocos-cli 的 web-mobile 插件及 web-common 公共实现。接口字段来自代码声明和实际读取逻辑，不代表服务端完整协议。未实际调用远程接口。

## 1. 接口总览

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/game/list` | 获取 APPID 下拉列表及代码版本 |
| POST | `/api/game/package/context` | 获取游戏打包上下文和代码版本 |
| GET | `/api/game/web/package/bridge` | 获取 Web Bridge 脚本地址 |
| POST | `/api/game/web/package/upload` | 上传加密 Web 构建包 |

发布阶段目前没有接入真正的发布接口。

## 2. 公共请求与响应

请求头：

```text
x-sud-at: <accessToken>
x-sud-encrypt-request: true
```

JSON POST 请求额外设置 `Content-Type: application/json`。上传接口使用 FormData，由运行环境生成 multipart boundary。

统一响应结构：

```ts
interface OpenPaasResponse<T> {
    ret_code: number; // 0 表示成功
    ret_msg: string;
    data: T;
}
```

HTTP 非成功状态或 `ret_code !== 0` 会抛出错误。

### 面板请求的地址与鉴权

- API 基地址：`pink.baseConfig.getConfig()` 返回的 `api.api`。
- 环境：同一配置的 `env`，不合法时使用 `prod`。
- Token 优先读取 `OPENPAAS_ACCESS_TOKEN`，其次 `SUD_ACCESS_TOKEN`；未设置时调用 `vscode.authentication.getSession('pink', [], { createIfNone: true })`。
- 面板封装返回的 `accessToken`、`uploadEnv` 是客户端附加值，不是这些业务接口的响应字段。

## 3. 获取游戏列表

```http
POST /api/game/list
```

请求体：

```json
{
  "page_no": 1,
  "page_size": 100
}
```

响应 `data`：

```ts
{
    records: Array<{
        game_id: string;
        game_name: string;
        game_icon?: string;
        code_version?: string | number | null;
    }>;
}
```

面板转换为 `games` 数组，每项包含 `id`、`name`、`icon`、`codeVersion`、`label`。`code_version` 转换为字符串；空游戏 ID 被过滤。

当前固定获取第一页最多 100 条，没有继续翻页。

## 4. 获取打包上下文

```http
POST /api/game/package/context
```

请求体：

```json
{
  "game_id": "<选中的游戏ID>"
}
```

响应 `data` 中声明的字段：

```ts
{
    public_key?: string;
    context?: Record<string, unknown>;
    context_ordered_json?: string;
    context_signature?: string;
    context_signature_version?: number;
}
```

代码还读取 `data.context.game_info.code_version`，规范化为字符串 `codeVersion`。面板封装返回原始 data 字段，并附加 `accessToken`、`uploadEnv`、`codeVersion`。

## 5. 获取 Web Bridge 脚本地址

```http
GET /api/game/web/package/bridge
```

无请求体和额外查询参数。

响应 `data`：

```json
{
  "link": "<Bridge脚本地址>"
}
```

`link` 不能为空。构建前钩子请求接口，将其保存为 `packages['web-mobile'].bridgeLink`，并附加当前 `accessToken`、`uploadEnv`。

构建时生成随机的 32 字节十六进制 `bridgeBuildToken`，将 Token 的全局赋值脚本与 Bridge 外部脚本标签插入 `index.html` 的第一个 script 标签前。页面启动时由浏览器请求 `bridgeLink` 下载脚本。

远程 Bridge 脚本内部使用的接口不在本次本地源码核对范围内。

## 6. 上传 Web 构建包

```http
POST /api/game/web/package/upload
Content-Type: multipart/form-data
```

表单参数：

| 字段 | 类型 | 来源与含义 |
|---|---|---|
| `package` | 文件 | 加密后的 `.zip.enc` 文件 |
| `game_id` | string | 平台参数 `appid`，兼容 `app_id` |
| `code_version` | string | 平台参数 `codeVersion`，缺失时读取 `OPENPAAS_CODE_VERSION` |
| `terminal` | string | web-mobile 固定为 `"2"`；web-desktop 为 `"1"` |
| `version` | string | 平台参数 `versionName` |
| `web_token_hash` | string | `bridgeBuildToken` 的 SHA-256 十六进制值 |
| `md5` | string | 加密前 ZIP 文件的 MD5 |
| `secret` | string | 本次上传随机生成的 16 字节 AES 密钥，以十六进制表示 |
| `entry_path` | string，可选 | 优先使用 `entryPath`；否则存在 `index.html` 时使用 `index.html` |

上传前将构建目录压缩为 ZIP，再使用 AES-128-GCM 加密。输出文件布局为 `12 字节 IV + 密文 +认证标签`。这里的 `secret` 由上传逻辑随机生成，不是直接使用平台参数 `encryptKey`。

响应 `data`：

```json
{
  "package_id": "<上传后的包ID>"
}
```

`package_id` 缺失会报错；成功后保存到 `task.buildExitRes.custom.upload.packageId`。
