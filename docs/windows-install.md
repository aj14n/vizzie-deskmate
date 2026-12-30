# Windows 手动安装与审批指南

适用于 Windows x64 上的 Figma 桌面版。受管设备请先确认组织允许执行下载并校验过的脚本、安装本机程序和注册当前用户的计划任务。若不允许，请将下方审批清单交给管理员。不要更改执行策略、关闭防护或提升权限重试。

## 在本机安装

1. 在 Figma 中打开「设计同桌」。点 **复制 PowerShell 命令**，得到一条完整命令。**复制 AI 安装指令** 包含发给助手的说明，只需选择其中一种方式。若仍只有旧按钮，请向组织获取新版插件。
2. 用运行 Figma 的同一用户打开新的 64 位 Windows PowerShell 窗口，检查命令来源，完整粘贴并执行一次。保留 SHA-256 校验。请勿将命令转发给管理员或粘贴到工单。授权有效期最长 24 小时，过期后回到插件重新复制。
3. 保留窗口，等待已有任务完成。若有任务等待授权或回答，先回插件处理。看到 JSON 回执中的 `"approved":true` 后回到 Figma 等待自动连接。按面板提示登录即可。

## 按回执排查

在面板展开 **安装失败？查看回执和手动安装说明**，只粘贴一行失败 JSON。面板在本机识别阶段并清空输入框。安装进程未启动时没有连接器回执。

| 看到的结果 | 如何处理 |
|---|---|
| AI 报 `CreateProcess rejected: blocked by policy` | 进程启动被拦截，无法据此判断连接器状态或具体策略。先确认手动执行是否获准，再按上方步骤操作。 |
| PowerShell 报脚本被禁止、`policy_blocked` 或 `service_disabled` | 请管理员核对脚本、应用控制或计划任务策略。不要连续重试。 |
| 下载失败或校验失败 | 停止执行，检查组织网络、正式发布来源和校验值。请勿直接运行临时文件。 |
| `approved:false` 且 `issue:repair` | 安装器已经运行。查看 `step` 并按下方步骤修复。旧版只有 `phase:setup` 时无法定位具体失败步骤。 |
| `step:lock`、`maintenance` 或 `cli_busy` | 等待其他安装、更新或已有任务结束。请勿结束占用端口的未知进程。 |
| `step:task_query`、`task_stop`、`task_register` 或 `task_start` | 分别表示查询、停止、注册、启动计划任务。若修复后仍失败，请管理员检查当前用户的计划任务权限和同名任务归属。 |
| `step:health` 或 `approval` | 分别检查本机服务是否成功启动、授权是否过期。仅授权失效时用面板中的授权指令。 |

**修复已有安装**　点 **已有安装？修复连接器**，再选 **复制 AI 修复指令** 或 **复制 PowerShell 命令**。此时命令使用 `repair`。曾连接成功的面板也会在持续重连失败后直接显示修复操作。修复优先复查本机服务和已验证的程序，必要时准备正式版本。默认等待任务完成，保留配对、对话和作品。无需先卸载、删除 `pending-installation.json`、清空数据目录或手工创建任务。

启动脚本由插件绑定到具体发布版本。它会优先检查已有安装，并可通过正式清单选取连接器。脚本和回执版本号可以不同。若仍失败，请向支持人员提供平台、版本、`phase`、`step` 和 `issue`，不要附带完整命令、配对令牌、账号、对话或作品。

## Windows 上使用 Codex

连接器优先使用 `VIZZIE_CODEX_BIN` 指定的路径，其次在计划任务的 `PATH` 中查找 `codex.exe`。如果没有找到，会通过 `Get-AppxPackage` 查询当前用户从 Microsoft Store 安装的 Codex 桌面版，使用应用自带的 CLI。无需手动把带版本号的安装目录加入 `PATH`。

用 ChatGPT 账号登录 Codex 后，在插件的新对话中打开 **运行设置** 选择 Codex 模型。若系统策略限制应用查询，已连接的豆包仍可使用。

## 供管理员审核

- **发布来源**　核对 [GitHub Releases](https://github.com/aj14n/vizzie-deskmate/releases) 中的 `vizzie-setup.ps1`、连接器 ZIP、Windows x64 Node.js ZIP 和[正式清单](https://raw.githubusercontent.com/aj14n/vizzie-deskmate/connector-stable/vizzie-stable.json)。命令核验脚本哈希，下载流程核验制品大小和 SHA-256。允许范围应覆盖经审核的 HTTPS 下载及其重定向。
- **依赖与进程**　Windows PowerShell、`curl.exe`、`tar.exe`、`schtasks.exe` 和连接器自带的 `node.exe`。按需从 npm 官方源获取[锁定的豆包 CLI 启动器](../scripts/agent-runtime/package-lock.json)并由其准备对应运行环境。
- **写入与启动**　正式安装在 `%LOCALAPPDATA%\Vizzie Deskmate` 下，使用临时目录解压。计划任务 `VizzieDeskmateDoubao` 在当前用户登录时以普通权限执行 `start-connector.ps1`。插件访问本机回环端口 4322，维护期间还使用 4323。
- **审批边界**　以上是正式版流程。源码开发版使用本地构建包及独立目录、任务和端口，见[本机开发与验收](guide.md#vd-dev)。
