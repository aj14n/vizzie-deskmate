<a id="chinese"></a>

![Vizzie Deskmate · 设计同桌](docs/images/Vizzie-Deskmate-4K.webp)

**中文** · [English](#english) · [使用指南](docs/guide.md) · [Releases](https://github.com/aj14n/vizzie-deskmate/releases)

**设计同桌**是一款 Figma 插件。选中图层，在插件里告诉豆包工作或 Codex 你想怎么改，结果会直接出现在画布上。改完的文字、颜色和布局都可以继续在 Figma 里编辑。

比如，选中一张海报，发一句「保留金属声波，把海报底色改成朱红」。你也可以让豆包工作检查尺寸、批量重命名图层，或把画板导出为 PNG、JPG、SVG 或 PDF。

![「夜航电台」改稿示例。左侧是改成朱红底的海报，右侧是设计同桌的对话面板。](docs/images/night-signal-still.webp)

## 预览团队技能

如果你的组织提供了[团队技能](docs/guide.md#团队技能)，把鼠标移到「快速开始」里的技能上，就能看到对应的图案。点击技能即可把它加入对话。下图使用示例技能。

在豆包工作「插件·技能」中安装、启用或更新技能，再回到设计同桌的「全部技能」点「刷新」。未启用团队技能也可以直接对话。

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/skill-preview-still.webp">
    <img src="docs/images/skill-preview.webp" width="480" alt="指针依次移过头像框设计、人物海报、图标套组和活动长页，欢迎页的字符蝴蝶随之变成各项技能的图案。">
  </picture>
</p>

## 怎么开始？

在 Apple 芯片 Mac 或 Windows x64 上打开 [Figma 桌面版](https://www.figma.com/downloads/)，选择一个你能编辑的文件。首次准备可使用能在本机执行命令的 AI 助手，Windows 也支持[手动安装](docs/windows-install.md)。[豆包工作 App](https://www.doubao.com/work) 和团队技能均可选。

**如果你的组织已经提供「设计同桌」**，在 Figma 里打开插件，直接[连接设计同桌](#connect-zh)。

<a id="dev-zh"></a>

### 从 GitHub 安装

按下面的步骤即可在本机生成插件和连接器，无需另外下载安装包。请先确认你能在 Figma 中导入开发插件。插件还需要[读取当前文件的标识](https://developers.figma.com/docs/plugins/api/figma/#filekey)才能操作画布。

开发构建需要 [Git](https://git-scm.com/downloads)、[Node.js 24](https://nodejs.org/en/download)（含 npm）和豆包 CLI 2.42.1 或更高版本。准备好后在终端或 PowerShell 中运行以下命令。

```sh
git clone https://github.com/aj14n/vizzie-deskmate.git
cd vizzie-deskmate
npm ci
npm run package:connector
npm run figma:dev
```

在 Figma 桌面版选择 **Plugins → Development → Import plugin from manifest**，导入仓库里的 `output/figma-dev/manifest.json`。然后在 **Plugins → Development** 中打开 **VD Dev · 自动连接**。

<a id="connect-zh"></a>

### 连接设计同桌

1. 在插件里点 **复制安装指令**（Windows 为 **复制 AI 安装指令**），发给同一台电脑的 AI 助手。Windows 也可点 **复制 PowerShell 命令**，按[手动安装与审批指南](docs/windows-install.md)执行。两种方式任选一种。
2. 连接器会准备独立的 Node.js 和所需的豆包 CLI。需要登录时，在 Figma 面板里扫码，无需回填配对码。
3. 在空白测试页发送「画一个 320 × 180 的绿色矩形。」点回复中的作品名可以定位到图层，再说「把它改成蓝色。」检查同一图层的颜色。

**使用 Codex**　连接器 0.2.28 起支持本机 Codex CLI。用 ChatGPT 账号登录 Codex 并授权访问 Figma 后，在新对话的 **运行设置** 中选择 Codex 模型。审批沿用 Codex 的设置。

**豆包工作新对话默认全部允许。** 豆包支持该模式时，从第一条消息开始就可以调用工具。若想逐次批准，请在发送前打开 **运行设置**，选择 **始终询问**。已有对话沿用原权限。

连接器在本机运行。所选助手可能在线处理选区文字、图层属性、预览和附件，请只使用允许分享的内容。

[导出设计](docs/guide.md#导出设计) · [团队技能](docs/guide.md#团队技能) · [更新](docs/guide.md#更新连接器) · [故障排查](docs/guide.md#遇到问题) · [开发指南](docs/guide.md#vd-dev)

---

<a id="english"></a>

# Vizzie Deskmate

[中文](#chinese) · **English** · [User guide in Chinese](docs/guide.md)

Vizzie Deskmate lets you edit a Figma design by chatting with Doubao Work or Codex. Select a layer, describe a change in the plugin, and see it on the canvas. You can keep editing the text, colors, and layout in Figma.

For example, select a poster and ask, “Keep the metallic waveform and change the background to vermilion.” You can also inspect dimensions, rename layers in batches, or export a frame as PNG, JPG, SVG, or PDF.

![Night Signal example with the updated poster on the left and the request in the plugin on the right.](docs/images/night-signal-still.webp)

## Preview team skills

If your organization provides team skills, hover over a skill in **快速开始** (Quick start) to see its artwork. Click to add it to your chat. The demo uses sample skills.

Manage skills in **插件·技能** in Doubao Work. After installing, enabling or updating a skill, return to **全部技能** (All skills) in the plugin and click **刷新** (Refresh).

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/skill-preview-still.webp">
    <img src="docs/images/skill-preview.webp" width="480" alt="The butterfly transforms into an avatar frame, a portrait poster, an icon set, and a long page as the pointer moves between skills.">
  </picture>
</p>

## Getting started

Open an editable file in [Figma Desktop](https://www.figma.com/downloads/) on an Apple Silicon Mac or Windows x64 PC. For initial setup, use an AI assistant that can run local commands or use PowerShell on Windows. The [Doubao Work app](https://www.doubao.com/work) and team skills are optional. The plugin interface is in Chinese.

**If your organization already provides Vizzie Deskmate**, open it in Figma and skip to [Connect to Vizzie Deskmate](#connect-en).

<a id="dev-en"></a>

### Install from GitHub

You can build the plugin and local connector from source without downloading anything from [Releases](https://github.com/aj14n/vizzie-deskmate/releases). Make sure you can import development plugins in Figma. The plugin also needs access to the [current file key](https://developers.figma.com/docs/plugins/api/figma/#filekey) to work on the canvas.

For a development build, install [Git](https://git-scm.com/downloads), [Node.js 24](https://nodejs.org/en/download) with npm, and Doubao CLI 2.42.1 or later. Then run these commands in a terminal or PowerShell.

```sh
git clone https://github.com/aj14n/vizzie-deskmate.git
cd vizzie-deskmate
npm ci
npm run package:connector
npm run figma:dev
```

In Figma Desktop, choose **Plugins → Development → Import plugin from manifest** and select `output/figma-dev/manifest.json` in the repository. Then open **VD Dev · 自动连接** under **Plugins → Development**.

<a id="connect-en"></a>

### Connect to Vizzie Deskmate

1. In Figma, click **复制安装指令** (**复制 AI 安装指令** on Windows) and send the instructions to your local AI assistant. On Windows, you can also choose **复制 PowerShell 命令** and follow the [manual setup guide in Chinese](docs/windows-install.md).
2. The connector manages its own Node.js runtime and prepares the Doubao CLI. If prompted, scan the QR code in Figma to sign in. Pairing finishes automatically.
3. In a blank test page, ask the plugin to draw a green 320 × 180 rectangle. Click the result name to locate it. Ask for a blue fill and check that the original layer changes color.

**Using Codex** requires connector 0.2.28 or later and a local Codex CLI. Sign in to Codex with ChatGPT and authorize Figma access. In a new chat, choose a Codex model in **运行设置** (Run settings). Codex uses its own approval settings.

**New Doubao Work chats default to 全部允许 (Allow all)** when available. This applies from the first message. To review each tool call, choose **始终询问** (Always ask) in **运行设置** (Run settings) before sending. Existing chats keep their own permissions.

The connector runs on your computer. The selected assistant may process selected text, layer properties, previews, and attachments online. Only share content you have permission to send.

---

## 许可证与署名 · License and credits

[MIT](LICENSE) · [上游署名 / Attribution](NOTICE.md) · [第三方声明 / Third-party notices](THIRD_PARTY_NOTICES.md)

Vizzie Deskmate adapts build and interface code from [FigCC](https://github.com/aj14n/FigCC/tree/49ea5c744ad8e104e139776cb9a51a4a2fc17eac), based on [FigClaw](https://github.com/PavelLaptev/FigClaw) by Pavel Laptev.
