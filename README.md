<a id="english"></a>

# Vizzie Deskmate

**English** · [中文](#chinese) · [使用指南](docs/guide.md)

Ask Doubao Work about a selection in Figma Desktop, edit native layers, or export a frame without leaving your design file.

## Start in Figma

You'll need an Apple Silicon Mac or Windows x64 computer, [Figma Desktop](https://www.figma.com/downloads/), and a signed-in Doubao Work account on the same computer. The standard connector needs [Node.js](https://nodejs.org/en/download) 20+ with npm. The organization setup flow uses the matching [first-use archive](https://github.com/aj14n/vizzie-deskmate/releases/latest) with its own runtime.

Organization plugins are available to members granted access by their administrator. This repository provides source code. The administrator includes the verification policy in the organization plugin. Team skills are optional. To use them, search for the plugin shown in your organization panel under **插件·技能** in the Doubao Work sidebar and install it before starting a new task.

1. Open **Vizzie Deskmate** in a Figma design file you can edit. Click **复制安装指令** (Copy setup instructions).
2. Paste the instructions into a new Doubao Work conversation and send once. Complete any sign-in and system permission prompts. Keep the plugin open. It connects automatically.

**Try a read-only request.** Select one rectangle and ask “What are the name, width and height of the selected layer? Leave the file unchanged.” Compare the result with the design panel. No team skill is required.

New chats can default to **全部允许** (Allow all) when supported. For a first run, open **运行设置 → 权限管理** and select **始终询问** (Always ask) if available. Check the target file and page before approving an edit.

## What runs on your computer

The plugin talks to a local connector on `localhost:4322` over HTTP and WebSocket. The connector uses ACP to run Doubao Work sessions and MCP to handle canvas operations. Requests can include selected text, layer metadata, previews and attachments. Doubao Work may process this data online. Use files you are allowed to share with the agent.

In **连接设置**, the Figma plugin badge shows its organization release number (`Ver.N`) and the connector badge shows the detected local version. Check the connector card for updates. If prompted, download, unzip and run the one-time update helper to upgrade an older connector without pairing again. Manual updates are the default. Enable **空闲时自动更新连接器** to install stable releases while the panel is open and idle. Updates wait for active tasks. If activation fails, the installer attempts to restore the previous version. After reconnecting, check your chat and canvas before retrying. Figma plugin updates are distributed separately.

<a id="dev-en"></a>

## Build a local plugin

From the repository root, use Node.js 24 and npm. The release workflow uses Node.js 24.14.0.

```sh
npm ci
npm run check
npm run package:connector
npm run figma:dev
```

In Figma Desktop, choose **Plugins → Development → Import plugin from manifest** and select `output/figma-dev/manifest.json`. Run **VD Dev · 自动连接** and follow the two steps above. This build uses a separate plugin ID, port 4332 and data directory. The Doubao account and installed native skills can still be shared. Keep the generated panel and setup instructions private because they contain local paths.

The connector requires a file key and page ID for canvas requests. The development manifest enables the private plugin API. Check that your Figma environment permits it. The generic manifest uses a placeholder ID. See the [development guide](docs/guide.md#vd-dev) for build options.

## License and credits

[MIT](LICENSE). Adapted from [FigCC](https://github.com/aj14n/FigCC/tree/49ea5c744ad8e104e139776cb9a51a4a2fc17eac), based on [FigClaw](https://github.com/PavelLaptev/FigClaw) by Pavel Laptev. See [attribution](NOTICE.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

---

<a id="chinese"></a>

# Vizzie Deskmate · 设计同桌

[English](#english) · **中文** · [使用指南](docs/guide.md)

在 Figma 桌面版选中图层，就能请豆包工作查看选区、修改原生图层或导出画板。

## 从 Figma 开始

准备一台 Apple 芯片 Mac 或 Windows x64 电脑，在同一台电脑上安装 [Figma 桌面版](https://www.figma.com/downloads/)并登录豆包工作。标准连接器需要 [Node.js](https://nodejs.org/en/download) 20 或更高版本及 npm。组织版初装指令会让 Agent 下载[对应平台的通用准备包](https://github.com/aj14n/vizzie-deskmate/releases/latest)，其中已含运行环境。

组织版插件仅对管理员授权的成员可见。管理员在组织版中加入校验配置，连接授权后自动同步到本机。团队知识包可选。如需团队技能，先在豆包工作左侧「插件·技能」中搜索并安装组织版面板提示的插件。

1. 在可编辑的 Figma 设计文件里打开「设计同桌」，点击 **复制安装指令**。
2. 在豆包工作中新建对话，粘贴并发送一次。按提示完成登录或系统授权，保持插件打开。准备完成后会自动连接并进入首页。

**先试一个只读任务。** 选中一个矩形，输入「告诉我选中图层的名称、宽度和高度，保持文件不变。」对照 Figma 属性面板核对结果。这个示例无需团队技能。

豆包工作支持时，新对话可能默认「全部允许」。首次试用建议在 **运行设置 → 权限管理** 中选择「始终询问」。批准编辑前，检查文件和页面是否正确。

## 数据与更新

插件通过 `localhost:4322` 与本机连接器通信。连接器通过 ACP 管理豆包工作会话，通过 MCP 处理画布操作。请求可能包含选区文字、图层属性、预览和附件。豆包工作可能在线处理这些内容，请只使用允许交给 Agent 的文件。

在「连接设置」分别查看 Figma 插件发布序号（`Ver.N`）和本机连接器版本。在连接器卡片中检查更新。旧版用户如看到「下载一次性更新助手」，请下载、解压并运行助手，无需重新配对。默认手动更新。开启「空闲时自动更新连接器」后，面板打开且空闲时会安装新的正式版。更新会等待进行中的任务结束。新版本启动失败时，安装程序会尝试恢复上一版。重连后先检查对话和画布结果，再决定是否重试。Figma 插件单独更新。

<a id="dev-zh"></a>

## 本地构建

在仓库根目录使用 Node.js 24 和 npm。发布工作流使用 Node.js 24.14.0。

```sh
npm ci
npm run check
npm run package:connector
npm run figma:dev
```

在 Figma 桌面版选择 **Plugins → Development → Import plugin from manifest**，导入 `output/figma-dev/manifest.json`。运行「VD Dev · 自动连接」，按上面的两步完成准备。

开发版使用独立的插件 ID、4332 端口和数据目录，仍可能共用豆包账号与已安装的原生技能。开发面板和准备指令含本机路径，请勿对外分发。画布请求需要文件标识和页面 ID，使用前请确认 Figma 环境允许开发版启用私有插件 API。通用清单中的插件 ID 是占位符。

[导出设计](docs/guide.md#导出设计) · [更新与回滚](docs/guide.md#更新连接器) · [故障排查](docs/guide.md#遇到问题) · [开发版配置](docs/guide.md#vd-dev)

## 许可证与署名

本项目采用 [MIT 许可证](LICENSE)，沿用了 [FigCC](https://github.com/aj14n/FigCC/tree/49ea5c744ad8e104e139776cb9a51a4a2fc17eac) 的部分构建和界面代码。FigCC 源自 Pavel Laptev 创建的 [FigClaw](https://github.com/PavelLaptev/FigClaw)。详见[上游署名](NOTICE.md)和[第三方声明](THIRD_PARTY_NOTICES.md)。
