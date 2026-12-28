# CLI 独立构建 Bundle：参考 Editor 的落地方案

核对日期：2026-12-15。

核对基线：2026-12-15 已从官方 `https://github.com/cocos/cocos-cli.git` 获取最新 `main`，提交 `a7fd0e21e2ddad3232ee5cc144b909cc317f252a`（PR #1084：分包边界检查）；Editor 参考本地提交 `a4724ddf`。以下 CLI 现状、路径和修改建议已按该 main 重新核对，不再以本地 beta.4 分支为依据。

交付范围：**仅更新落地文档，不实现代码，不提交或推送实现，不运行构建。** 文中的新增文件、接口和命令均为待实施方案。当前暂不实现 PinK 界面；界面支持单列为后续可选工作。

路径约定：

- CLI：`H:\cocossolution\cocos-cliori\cocos-cli`
- Editor：`H:\cocossolution\cocos-editor`
- 下文表格中的路径分别相对于上述仓库根目录。

## 1. 结论与范围

CLI 已有独立 Bundle 构建 API 和资源处理核心，不需要重新搬运整套构建器。需要补齐的是：**独立入口参数整理、项目环境初始化、独立任务缓存初始化、返回结果、命令行入口，以及失败清理和验收测试**。

应复用 CLI 现有的 `BundleManager`、脚本编译、自动图集、纹理压缩、资源依赖处理和 Bundle 输出逻辑。Editor 的任务选项组装是主要参考对象；不能直接迁移依赖 `Editor.Message`、`Editor.Panel`、Electron worker 的宿主代码。

必须区分两条已有流程：

| 流程 | CLI 入口/实现 | 行为 |
| --- | --- | --- |
| 独立导出指定 Bundle | `src/core/builder/index.ts:154` → `BundleManager` | 对应 Editor 独立“构建 Bundle”面板。本方案主要补齐此流程 |
| 常规构建任务的 Bundle 模式 | `src/core/builder/worker/builder/index.ts:110、180`，`buildMode === 'bundle'` | 先执行 BuildTask 初始化和 init 钩子，再调用 BundleManager，并运行部分 setting tasks、写 settings.json |

`buildMode: 'bundle'` 和 `buildBundleOnly: true` 不是同一个开关。前者决定 BuildTask 路由，后者影响 BundleManager 是否补全其他 Bundle、内置 Bundle 和输出路径。不能只设置前者就视为完成独立导出功能。

### 最新 main 对方案的影响

1. `BuildTask` 已继承 `BuildTaskCore`。公共初始化在 `src/core/builder/worker/builder/task-core.ts`，其中 `init():91` 初始化缓存，`initOptions():129` 调用 `checkProjectSetting()`。不能再按旧分支认为这些实现仍全部位于 BuildTask 的 index.ts。
2. `src/core/launcher.ts` 使用 `loadBuilder()`，通过 `importPackModule('builder-common', 'core/builder')` 加载构建包。新增 Bundle 命令必须沿用该方式，不能恢复为跨包直接运行时 import。
3. 当前 main 已引入 `src/core/packs/packs.json` 和 `npm run check:packs`。公共资源/参数代码与最终构建入口属于不同职责层，新增代码应遵守分包方向。
4. 独立 Bundle 的核心缺口仍存在：createBundleBuildTask 直接透传内层配置、未处理外层 dest 和独立标记；独立缓存初始化与成功结果路径也没有自动补齐。
5. 引擎模块规则应直接复用 main 的 `checkProjectSetting()`：它根据所选配置组重新解析模块、按平台过滤、应用项目覆盖并确定 customPipeline。不要复制此前旧分支的实现或强制添加模块。

## 2. Editor 的实际调用流程

1. `app/builtin/builder/source/contributions/inspector/directory/index.ts`：目录 Inspector 打开 Bundle 构建面板并传入目录配置。
2. `app/builtin/builder/source/panels/build-bundle/panel.ts:163`：`generateBundleBuildOptions()` 组装 `buildTaskIds`、`dest`、`id`、`bundleConfigs`、`taskName`。
3. 同文件 `onBuild()` 请求 `builder/add-bundle-task`。
4. `app/builtin/builder/source/browser/tasks.ts:792`：`_addBundleTask()` 做忙碌检查、任务创建、入队；`_initBundleTaskOption()` 根据 `buildTaskIds` 取已有任务配置并深拷贝为 `optionList`。
5. 同文件 `BundleTaskItem.run():317`：逐项校验平台、计算 `dest = join(外层 dest, options.outputName)`，覆盖 `bundleConfigs`、`buildBundleOnly: true`、任务标识和日志路径。
6. `app/builtin/builder/source/worker/message.ts:24`：注册 `build-worker:build-bundles`。
7. `app/builtin/builder/source/worker/index.ts:349`：顺序处理 optionList，创建 BundleManager，汇总进度；遇到失败结束后续任务，清理当前任务与日志状态。
8. `app/builtin/builder/source/worker/builder/asset-handler/bundle/index.ts`：执行 Bundle 数据、脚本、资源及输出流程。

Editor 继承的是已经存在的构建任务配置，不是只凭目录和平台从零生成所有参数。CLI 没有相同的面板任务表，必须提供等价的配置来源。

## 3. CLI 已有代码与已确认缺口

| 文件 | 已有实现 | 需处理的问题 |
| --- | --- | --- |
| `src/lib/builder/builder.ts` | 导出 `buildBundleOnly()`、`createBundleBuildTask()` | 保留 SDK 入口，补接口说明和稳定类型；不是新增一个同名 API |
| `src/core/builder/@types/protected/options.ts:130` | IBundleBuildOptions 包含 taskName、dest、buildTaskOptions、logDest、buildTaskIds | buildTaskIds 没有像 Editor 一样解析为任务配置；外层 dest 与内层 dest 语义不完整 |
| `src/core/builder/index.ts:148` | createBundleBuildTask 直接调用 `BundleManager.create(bundleOptions.buildTaskOptions)` | 未合入外层 dest；未设置 buildBundleOnly；未经过专用的参数补全与平台校验 |
| `src/core/builder/index.ts:154` | 日志、进度、执行和错误结果包装已存在 | 外层 taskName/logDest 未完整规范到内部任务参数；成功返回值需补真实 dest；保留特定错误码 |
| `src/core/builder/worker/builder/asset-handler/bundle/index.ts` | 独立任务创建 `new BuilderAssetCache()`，嵌套任务复用父缓存 | 独立路径未调用 `cache.init()`；正常 BuildTask 继承的 `BuildTaskCore.init()` 会调用。需给独立任务补初始化，避免连续构建沿用旧资源缓存 |
| 同上，pipeline、initBundle、buildScript、outputBundle | Bundle 流水线已完整存在 | 复用；不要再迁移一份 Editor 的实现覆盖 CLI 已有适配 |
| `src/core/builder/worker/builder/manager/task-base.ts:27` | buildExitRes 默认 `dest: ''` | BundleManager 中未发现填充该 dest 的代码，独立接口成功结果可能仍为空 |
| `src/core/builder/test/build-bundle-only.spec.ts` | 有日志命名与日志恢复相关 mock 测试 | 未验证选包、输出路径、真实资源依赖和运行时加载 |
| `src/commands/build.ts`、`src/api/index.ts`、`src/core/launcher.ts:132` | 常规项目构建命令、初始化与关闭链路 | 没有等价的独立 Bundle 命令链路，需要新增并复用已有生命周期和按包加载机制 |

缓存问题的依据：`BuilderAssetCache.init()` 位于 `src/core/builder/worker/builder/manager/asset.ts:41`，调用 `buildAssetLibrary.init()`；后者会重置资源索引、依赖和元数据缓存。虽然资源库有部分惰性加载能力，但不能据此省略独立构建的任务级初始化。

## 4. 按文件落地清单

### 4.1 高优先级：完成 SDK 独立 Bundle 流程

| CLI 文件 | 参考 Editor 代码 | 修改内容 |
| --- | --- | --- |
| `src/core/builder/@types/protected/options.ts`、`@types/public/options.ts` | browser/tasks.ts 中 BundleTaskItem 和 Editor 的 IBundleBuildOptions | 明确独立请求与内部完整参数的区别；沿用 buildTaskOptions 的单配置请求。第一阶段不新增 Editor 专用任务 ID 查询；对只有 buildTaskIds 的调用明确报参数错误 |
| 新增 `src/core/builder/share/bundle-options-validator.ts` | BundleTaskItem.run、_initBundleTaskOption | 深拷贝输入，加载平台默认配置，合并任务配置，校验选择的 Bundle、目标平台、路径、压缩类型；生成 taskId；强制 buildBundleOnly=true；明确 dest 规则 |
| `src/core/builder/index.ts` | browser/tasks.ts 参数组装、worker/index.ts 执行包装 | createBundleBuildTask 统一调用规范化函数；buildBundleOnly 复用该入口，避免两者参数行为不同；完成错误码、进度、结果 dest 的填充 |
| `src/core/builder/manager/plugin.ts`、`share/common-options-validator.ts` | Editor 继承已有任务配置的行为 | 抽出或复用 Bundle 所需的默认值与校验。不要直接无条件调用整套 checkOptions：它按全部常规构建选项校验，会引入启动场景、整包路径等不必要约束 |
| `src/core/builder/worker/builder/task-core.ts`（参考为主） | main 的 BuildTaskCore.init/initOptions | 核对独立流程缺少的项目设置、缓存和资源初始化步骤。共享逻辑按需抽取，不能通过创建完整 BuildTask 来间接补参数，也不能对嵌套流程重复初始化 |
| `src/core/builder/worker/builder/asset-handler/bundle/index.ts` | Editor BundleManager 流程 | 独立任务在首次资源查询前调用 cache.init；嵌套任务复用父缓存，不重复 reset；成功时返回真实输出路径；继续使用现有 withHookLifecycle |
| `src/core/builder/worker/builder/manager/task-base.ts` 及相关执行包装（按需） | Editor worker 的任务清理 | 审核并补齐独立任务的取消、资源锁、子进程和日志恢复。不要无条件关闭宿主共享服务；清理本任务拥有的资源 |
| `src/lib/builder/builder.ts` | 无需复制 Editor 消息接口 | 保持现有导出兼容，公开输入/输出约定。宿主已启动项目环境时直接调用 SDK，不再重复 Launcher.import |

`buildBundleOnly()` 目前只检查 builder.error，未用 builder.run() 的返回值判定失败；实施时应把返回 false、取消以及异常统一为失败结果，保留非零的静态编译等错误码。参数错误应返回 PARAM_ERROR，不能全部笼统映射为 BUILD_FAILED。

建议的规范化步骤（设计伪代码，不是当前可直接调用的新接口）：

```ts
async function normalizeBundleBuildOptions(request) {
    // 1. 深拷贝；避免把本次 dest、选包结果回写构建面板配置。
    const input = cloneConfigValue(request.buildTaskOptions);
    // 2. 校验平台已注册，合并平台默认值和本次任务配置。
    // 3. 使用专用规则补齐 includeModules、engineInfo、脚本/资源序列化参数。
    //    引擎模块配置沿用 CLI 既有解析链路，不能另造一套默认模块。
    // 4. 校验 bundleConfigs、root、输出路径和目标平台压缩能力。
    // 5. 外层 dest 为最终输出目录，避免调用者与内部重复追加 outputName。
    return {
        ...normalized,
        dest: resolvedDest,
        buildBundleOnly: true,
        taskId,
        taskName: request.taskName,
        logDest: resolvedLogDest,
        bundleConfigs: validatedBundles,
    };
}
```

以上 `normalized` 等变量表示待实现的处理结果。应保留已有兼容字段，不能将伪代码直接复制成实现。

### 4.2 高优先级：增加命令行可用入口

建议新增 `build-bundle` 命令，而不改变已有 `build` 的整包语义。

| 文件 | 修改内容 |
| --- | --- |
| 新增 `src/commands/build-bundle.ts` | 读取 project、platform、build-config、bundle-config、dest；调用统一 API，透传退出码 |
| `src/commands/index.ts` | 导出新命令并加入命令类类型 |
| `src/cli.ts` | 实例化并注册新命令 |
| `src/api/index.ts` | 新增一次性构建入口，创建 Launcher；使用 try/finally 保证 close |
| `src/core/launcher.ts` | 新增 Bundle 构建方法：simple 模式 → import 项目 → 经 loadBuilder() 获取构建包 → init 目标平台 → 调用 builder.buildBundleOnly |
| API 参数 schema/生成入口（随新增 API 接入方式调整） | 新增独立 Bundle 参数定义；不得把完整工程构建 schema 不加区分地套用到独立请求 |

新增跨包运行时调用遵循 main 的 `importPackModule`/`requirePackModule` 约定。`src/core/packs/packs.json` 仅在新入口/文件归属确有需要时更新，不为绕过检查随意增加反向依赖；类型引用使用 `import type`。

建议命令形态（待实现，目前不存在）：

```powershell
cocos build-bundle -j "G:\Projects\Demo" -p web-mobile `
  --build-config "G:\Projects\Demo\bundle-base.json" `
  --bundle-config "G:\Projects\Demo\bundle-selection.json" `
  --dest "G:\Projects\Demo\build\bundles\web-mobile"
```

`bundle-selection.json` 建议格式：

```json
{
  "bundleConfigs": [
    { "root": "db://assets/dlc", "name": "dlc", "output": true }
  ]
}
```

build-config 提供目标平台、引擎模块、debug、sourceMaps、MD5、资源处理和插件选项等基础配置；不是要求用户事先完整构建一次项目。没有提供配置文件时，应从平台默认配置和项目设置生成所需参数。

### 4.3 中优先级：多配置和宿主集成

- Editor 的 optionList 支持一次按多个现有任务配置导出，CLI 第一阶段可先保证单配置正确；如要求完整对齐，再新增可序列化的配置列表，逐项顺序构建。
- 多配置输出遵循 Editor 的分目录语义：`join(baseDest, outputName)`。校验 outputName 非空、无路径穿越、各配置最终目录不重复。
- `buildTaskIds` 属于宿主任务管理器的 ID。PinK 应先解析为配置快照，再调用 CLI；CLI 不读取 Editor 的任务表。
- 多任务进度采用 `(index + progress) / count`；首个失败停止，返回失败项及已完成输出，不能用最后一个成功覆盖前面的失败。
- PinK 面板/目录菜单可以参考 Editor 的目录 Inspector、build-bundle 面板交互，但 UI、Editor 消息广播、Vue 模板不迁入 CLI。

### 4.4 可选界面支持（当前不实施）

命令行或脚本调用 SDK 均不需要新增界面。后续若在 PinK 提供 Editor 同类交互，需要由 PinK 实现：

| 界面内容 | 对 CLI 的调用/约束 |
| --- | --- |
| 已配置 Bundle 的目录右键“构建 Bundle” | 带入目录 URL 和 Bundle 名称 |
| 选择现有构建配置 | PinK 解析配置快照，传入 buildTaskOptions；不将宿主任务 ID 当成完整配置 |
| Bundle 列表及输出目录 | 使用同一 SDK 参数规范化规则，避免 UI/命令行产生不同语义 |
| 开始、取消、进度、查看日志、打开输出目录 | 复用 task 的 update/break 能力及最终结果；补齐宿主通信接口 |

不重复实现完整的平台参数面板，优先复用已有构建配置。界面源文件路径需在取得 PinK 仓库后另行确定，不能在 CLI 仓库中虚构或直接移植 Editor Vue 页面。

## 5. 关键行为约定

### 参数和选包

1. 单配置请求外层 dest 建议定义为最终输出目录；若调用者仅给内层 dest，可兼容回退。两者均有值时外层优先，并在 API 文档中明确。这是拟议规则，目前入口没有处理外层 dest。
2. `bundleConfigs` 不能为空。校验所有指定项，不能让“某项无效但剩余项可构建”悄悄成功。
3. 普通 Bundle 的 root 使用资源数据库 URL，并确认目录存在、属于项目可构建资源。是否允许临时将非 Bundle 目录导出应明确设计；初版建议仅接受已配置 Bundle 的目录。
4. 内置 main/internal/start-scene 有专门处理，不能把普通目录校验套给它们；内置包所需场景、依赖参数需分别校验。
5. 不要在外层覆盖 bundle meta 中已有优先级、压缩规则。当前 patchProjectBundleConfig 有既有配置优先级，应按 Editor 对齐并写测试；若改变显式请求与 meta 的优先级，需要单独说明。
6. 独立导出不自动开启内置服务器、不生成可运行整包。useBuiltinServer、启动场景必填、整包输出目录约束应按此模式豁免或明确忽略，不能沿用整包校验导致离线命令失败。

### 生命周期和产物

- 保留 Bundle 的六个现有阶段钩子：onBeforeBundleInit/onAfterBundleInit、onBeforeBundleDataTask/onAfterBundleDataTask、onBeforeBundleBuildTask/onAfterBundleBuildTask。
- 独立 BundleManager 已使用 withHookLifecycle，嵌套模式共享父任务生命周期；不要重复初始化插件或重复通知错误。
- 不应为了平台参数而把全部 onBeforeBuild/onAfterBuild 整包钩子搬到独立流程：其中可能含签名、游戏配置或整包目录搬运。必要参数应在规范化阶段补齐，特定 Bundle 行为使用已有 Bundle 钩子。
- 独立导出一般输出 `<dest>/<bundleName>/config*.json`、`index*.js`、import/native 等资源；实际文件名和目录取决于 MD5、压缩和平台配置。
- buildBundleOnly=true 时，普通远程包/分包不再通过正常构建分支自动搬到 remote/subpackages。上传部署结构和小游戏分包声明不是独立导出的自动副作用。
- 复用 BundleManager 设置 bundleCommonChunk 的现有行为，核验脚本产物不依赖本次未导出的根目录脚本。
- 独立导出不承诺生成整包 settings.json、game.json、application.js 或引擎。运行方须提供匹配引擎、平台适配、依赖 Bundle；通过 URL 加载时按目标运行时能力验证脚本加载。
- clearBundleDest 会清空各输出 Bundle 目录。清理之前完成所有参数校验，拒绝源 assets、项目根目录等危险输出位置，避免不同任务输出冲突。
- 输出校验需要覆盖最终配置（含 meta 与钩子修改后的 dest/scriptDest），检查目录之间的相同、祖先/子目录关系以及符号链接/junction 后的实际路径；必须一次性校验所有目标，再开始删除。只检查请求参数或只比较字符串前缀不够。
- 常驻宿主应串行执行涉及共享资源库/脚本状态的 Bundle 构建，先复用宿主调度能力，不直接复制 Editor 的全局 worker/taskMap。
- 忙碌保护不能只放在 buildBundleOnly 包装函数：createBundleBuildTask 返回的任务也可被直接 run，并可能与常规构建冲突。应在共享任务执行/宿主调度层统一处理。取消时要保证脚本或纹理子任务结束后再释放锁，不能一边继续写文件一边报告取消完成。

## 6. 不需要整份迁移的代码

以下 CLI 文件已有等价职责，只需结合回归结果针对性修补：

- `src/core/builder/worker/builder/asset-handler/bundle/index.ts`、`bundle.ts`、`json-group.ts`、`bin-group.ts`、`pac.ts`、`texture-compress.ts`。
- `src/core/builder/worker/builder/asset-handler/script/index.ts` 及其脚本编译子进程。
- `src/core/builder/share/bundle-utils.ts`、Bundle 资源过滤与依赖工具。
- `src/core/builder/worker/builder/manager/task-base.ts` 的现有生命周期和进度基础设施。

Editor 的 `panels/build-bundle`、目录 Inspector、browser/tasks.ts 的 UI 通知、worker/message.ts 的消息注册仅作为行为参考；其中参数整理和执行策略迁移到 CLI 服务层，宿主 UI 留给 PinK。

## 7. 验收测试和实施顺序

实施顺序：参数契约及规范化 → 独立缓存初始化/结果修复 → SDK 用例 → CLI/Launcher 入口 → 实际产物和运行时加载 → 多配置/PinK 集成。

| 测试 | 验收标准 |
| --- | --- |
| 首次独立构建，无历史整包构建 | 项目导入后能构建指定 Bundle，不依赖之前 BuildTask.init 遗留状态 |
| 同进程连续构建，期间修改资源/依赖 | 第二次包含最新修改，不使用第一次的陈旧索引与依赖 |
| 仅选 A，项目还有 B | 不额外输出 B/main/internal；A 引用 B 时符合既有 Bundle 依赖规则 |
| 场景、Prefab、脚本、贴图、自动图集 | config、脚本、资源齐全；宿主能够 loadBundle 并实例化含自定义组件的资源 |
| debug/MD5/压缩配置组合 | 文件命名、配置引用与脚本依赖一致，版本信息正确 |
| web-mobile 和至少一个小游戏平台 | 采用相应平台配置；不误触发签名或生成完整 game.json；小游戏加载限制有验证 |
| 空 bundleConfigs、错误 root/平台/压缩类型 | 清空输出目录前返回参数错误，不能假成功 |
| 外层/内层 dest、不安全路径、重复输出目录 | 规则明确、无目录重复追加和路径越界 |
| 静态编译失败、插件报错、取消 | 返回正确失败码，清理本任务资源；下一次构建可正常启动 |
| SDK 返回结果 | 成功 dest 为实际绝对输出目录，日志路径和任务名正确 |
| 多配置（如实现） | 顺序执行、分目录、进度连续，失败后不继续覆盖结果 |

建议扩充 `src/core/builder/test/build-bundle-only.spec.ts`，新增参数规范化测试与真实 Bundle 构建集成测试。普通项目构建和 `buildMode: 'bundle'` 也需要覆盖，保证补丁没有改变已有路由。

未来完成实现后执行 `npm run check:packs` 检查 main 的分包边界，执行 `npm run build` 更新类型声明及产物，并运行上述针对性测试。测试应覆盖真实资源与运行时加载，不能仅以 mock 的 BundleManager.run 成功作为功能完成依据。

本次文档更新没有实施上述代码，也没有执行上述构建或功能测试。对最新 main 的核对属于源码静态分析，真实产物与加载行为留待实施阶段验证。
