# cocos-cli beta.3 恢复 Web OpenPaaS 功能实施说明

本次恢复提交 `61432307269111506af19fea859decaa46a339a0` 回退的 Web Mobile 和 Web Desktop OpenPaaS 功能，并合并到引擎模块调整分支的最新代码。在现有 cocos-cli 仓库中新建分支，迁移恢复工作区的修改。

## 基线与工作目录

| 项目 | 值 |
| --- | --- |
| 目标基线 | `origin/fix/engine-modules-align-editor-beta3` |
| 基线提交 | `7e5613812d181095e2e64dfec5c624796833f0ff` |
| 本地分支 | `fix/restore-web-openpaas-on-editor-beta3` |
| 实施工作区 | `H:\cocossolution\cocos-cliori\cocos-cli` |
| 迁移来源 | `H:\cocossolution\cocos-cliori\cocos-cli-restore-web-openpaas` |

本次修改 cocos-cli 内置 Web 平台，不修改独立的 cocos-gi-openpaas 仓库。后续提交、测试和合并命令均应在实施工作区执行。

## 恢复后的功能

1. Web Mobile 和 Web Desktop 构建面板展示 OpenPaaS 游戏选择，支持刷新游戏列表，并根据游戏 ID 获取包上下文与代码版本。
2. 扩展宿主读取 OpenPaaS 服务地址及登录凭据，在构建前取得 Bridge 链接，注入对应平台的 `packages` 配置。
3. 生成 `index.html` 时，在第一个脚本之前插入 Bridge Token 和 Bridge 脚本，并将 Token 写入平台构建选项。
4. 恢复 `upload` 阶段，复用现有 `web-common/upload.ts` 完成上传前校验、打包、加密、接口调用和上传结果返回。
5. 保留 beta.3 的移动端发布构建默认值、WebGPU 配置、动态引擎模板路径、运行按钮文案及移动端预览功能。

恢复后的模板构建要求提供 `bridgeLink`；缺失时现有 `injectBridgeScripts` 会报错。Pink 构建面板通过前置钩子获取该值，直接使用 CLI 构建时需自行提供。若产品要求同时支持无 OpenPaaS 登录的普通 Web 构建，应另行增加显式开关及对应分支，不能将本次恢复视为已支持该模式。

## 文件与修改内容

以下路径均相对于实施工作区。`{web-mobile,web-desktop}` 表示两个平台各自的同名文件。

| 文件 | 修改内容 |
| --- | --- |
| `src/core/builder/platforms/{web-mobile,web-desktop}/src/config.ts` | 恢复 `appid`、`versionName`、`uploadEnv`、`accessToken`、`codeVersion`、`bridgeLink`、`bridgeBuildToken`、`entryPath`、`encryptKey`；恢复密钥校验和 `upload` 阶段，保留最新公共配置和模板 getter。 |
| `src/core/builder/platforms/{web-mobile,web-desktop}/src/hooks.ts` | 模板渲染后调用 `injectBridgeScripts`；恢复 `onBeforeUpload`、`upload`、`onAfterUpload` 和原有 `publish` 转发函数。 |
| `src/core/builder/platforms/{web-mobile,web-desktop}/src/type.ts` | 补充上述平台字段及 `UploadEnv` 联合类型。 |
| `src/core/builder/platforms/{web-mobile,web-desktop}/src/view/build-config-host.ts` | 恢复游戏列表、包上下文、Bridge 接口调用、凭据读取与构建前配置注入；移动端继续提供预览 URL 和二维码。 |
| `src/core/builder/platforms/{web-mobile,web-desktop}/src/view/build-config.tsx` | 恢复游戏选择、刷新、上下文状态与错误展示；保留 OpenPaaS 父平台下避免重复选择游戏的逻辑。 |
| `src/core/builder/platforms/{web-mobile,web-desktop}/package.json` | 恢复自定义界面字段；桌面端恢复 `customView`、`customExtensionHost` 及界面构建脚本声明。 |
| `src/core/builder/platforms/{web-mobile,web-desktop}/i18n/en.js`、`i18n/zh.js` | 恢复游戏选择、版本、上传环境、Bridge、密钥及发布按钮文案。 |
| `src/core/builder/platforms/{web-mobile,web-desktop}/tsconfig.view.json` | 支持恢复后的宿主与界面类型检查；桌面端文件重新加入。 |
| `src/core/builder/platforms/web-desktop/scripts/build-view.js` | 重新加入桌面端浏览器界面与扩展宿主打包入口。 |
| `src/core/builder/platforms/types/react-shim.d.ts` | 补充 `useCallback` 声明，使恢复后的两个界面通过类型检查。 |
| `src/core/builder/index.ts` | 创建 Web `upload` / `publish` 阶段时读取历史构建选项，再合并运行时凭据；其他 Web 阶段仍使用最新代码的最小配置逻辑。 |
| `src/core/builder/test/create-build-stage-task.spec.ts` | 增加移动端、桌面端上传测试，验证历史游戏 ID 和 Bridge Token 保留，运行时访问令牌覆盖旧值。 |
| `packages/cocos-cli-types/__tests__/__snapshots__/dts-snapshot.test.ts.snap` | 同步两端新增公开字段及上传环境类型。 |

`web-common/upload.ts`、`web-common/utils.ts` 和 `web-common/publish.ts` 已存在，因此本次复用而未改写。

## 合并时必须保留的处理

### 补齐桌面端的后续删除

`6143230` 之后的 `648ccd2` 又删除了桌面端界面、宿主、打包脚本、类型和上传钩子。仅执行 `git revert 6143230` 会恢复对不存在文件的引用。因此本次补齐相关桌面端文件，但不整体反转 `648ccd2`，避免覆盖其后演进的任务管理逻辑。

### 上传阶段读取构建结果

最新代码此前对 Web 阶段统一使用空 `packages`，恢复上传后会丢失 `appid` 和构建时生成的 `bridgeBuildToken`。调整后的判断为：

```ts
if (options.platform.startsWith('web') && stageName !== 'upload' && stageName !== 'publish') {
    buildOptions = { platform: options.platform, packages: {} } as any;
} else {
    buildOptions = readBuildTaskOptions(options.dest);
    if (!buildOptions) { throw new Error('Build options is not exist!'); }
}
mergeBuildStageRuntimeOptions(buildOptions, options);
```

先读取构建产物中的 `cocos.compile.config.json`，再合并新令牌，保证上传使用的 Token 与构建产物一致。

### 发布含义

面板的“发布”文案对应 `upload` 阶段。现有 `web-common/publish.ts` 的正式发布 API 仍是占位实现，本次只恢复原有转发函数，未新增正式发布阶段，也不应据此宣称已实现正式上线。

## 验证步骤

当前工作区使用 cocos-cli 原有依赖。其他机器应先按该仓库正常开发流程安装依赖。

```powershell
Set-Location H:\cocossolution\cocos-cliori\cocos-cli
node workflow/prepare-dts.js
node node_modules/typescript/bin/tsc --noEmit --incremental false --pretty false
node node_modules/typescript/bin/tsc --noEmit -p src/core/builder/platforms/web-mobile/tsconfig.view.json
node node_modules/typescript/bin/tsc --noEmit -p src/core/builder/platforms/web-desktop/tsconfig.view.json
node src/core/builder/platforms/web-mobile/scripts/build-view.js
node src/core/builder/platforms/web-desktop/scripts/build-view.js
node node_modules/jest/bin/jest.js --runInBand --runTestsByPath src/core/builder/test/create-build-stage-task.spec.ts src/core/builder/test/execute-build-stage-task.spec.ts src/core/builder/test/query-platform-build-schema.spec.ts
git diff --cached --check
```

已完成：主工程 TypeScript 检查、两端界面 TypeScript 检查、两端界面打包，以及上述 3 个测试文件的全部 39 个测试。

迁移到 cocos-cli 原工作区后，完整 DTS 生成已通过；DTS 兼容性检查的 13 个测试和 12 个快照全部通过。此前目录连接导致的依赖路径问题已消除。验证日志位于工作区 `.cache/restore-tests.log`、`.cache/restore-dts.log` 和 `.cache/restore-snapshot.log`。

### 登录环境验收

以下步骤需在可访问 OpenPaaS 的 Pink 环境执行，当前尚未进行真实服务验收。

| 操作 | 通过标准 |
| --- | --- |
| 登录后分别打开两端构建面板 | 游戏列表正常加载，刷新可用；无权限或请求失败时显示错误。 |
| 选择有上传权限的测试游戏 | 平台 `appid` 与选择一致，`codeVersion` 来源于包上下文。 |
| 执行构建 | 成功获取 Bridge 链接；生成的 `index.html` 在其他脚本之前加载 Token 和 Bridge。 |
| 检查构建选项 | 对应平台保存非空 `bridgeBuildToken`，与 HTML 内注入值一致；不要将访问令牌复制到文档或提交。 |
| 执行上传 | 沿用构建时的游戏 ID 与 Token，使用有效访问令牌；返回成功的 `custom.upload` 结果。 |
| 移动端预览与 WebGPU | 预览 URL、二维码及安全上下文提示仍按当前配置工作。 |
| 通过 OpenPaaS 父平台构建 | 子界面不重复要求选择游戏，平台配置正确传递。 |
| 负向检查 | 缺少 Bridge 链接时构建失败；缺少游戏 ID、版本或 Bridge Token 时上传被明确阻止。 |

## 提交与合入

以下命令用于复核和提交迁移结果；后续开发直接在现有仓库切换或创建分支。真实服务验收仍需在可访问 OpenPaaS 的环境执行。

```powershell
git status --short
git diff --cached --stat
git diff --cached
git add docs/web-openpaas-restore-beta3.md
git commit -m "fix(web): restore OpenPaaS build and upload on beta.3" -m "Restore Web Mobile and Desktop game selection, bridge injection and upload hooks. Preserve latest beta.3 behavior and load persisted Web upload options with runtime credentials."
git fetch origin
git merge origin/fix/engine-modules-align-editor-beta3
```

如果远端基线又有更新，解决冲突后重新执行上面的验证步骤。随后推送独立分支，创建以 `fix/engine-modules-align-editor-beta3` 为目标的 PR：

```powershell
git push -u origin fix/restore-web-openpaas-on-editor-beta3
```

提交和推送不代表已向目标分支合入。需要撤销已合入的恢复时，对恢复提交执行 `git revert <恢复提交号>`，保留后续代码历史；若通过 PR 合入，应使用平台提供的 PR 回退流程。
