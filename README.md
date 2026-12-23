<a id="chinese"></a>

![Vizzie Deskmate · 设计同桌](docs/images/Vizzie-Deskmate-4K.webp)

**中文** · [English](#english) · [使用指南](docs/guide.md) · [Releases](https://github.com/aj14n/vizzie-deskmate/releases/latest)

**设计同桌**是一款 Figma 插件。选中图层，在插件里告诉豆包工作你想怎么改，结果会直接出现在画布上。改完的文字、颜色和布局都可以继续在 Figma 里编辑。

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

在同一台电脑（Apple 芯片 Mac 或 Windows x64）上安装 [Figma 桌面版](https://www.figma.com/downloads/)和[豆包工作](https://www.doubao.com/work)。登录豆包工作，在 Figma 里打开一个可编辑的设计文件。编辑和导出画板无需安装团队技能。

**如果你的组织已经提供「设计同桌」**，在 Figma 里打开插件，直接[连接豆包工作](#connect-zh)。

<a id="dev-zh"></a>

### 从 GitHub 安装

按下面的步骤即可在本机生成插件和连接器，无需另外下载安装包。请先确认你能在 Figma 中导入开发插件。插件还需要[读取当前文件的标识](https://developers.figma.com/docs/plugins/api/figma/#filekey)才能操作画布。

安装 [Git](https://git-scm.com/downloads) 和 [Node.js 24](https://nodejs.org/en/download)（含 npm），然后在终端或 PowerShell 中运行以下命令。

```sh
git clone https://github.com/aj14n/vizzie-deskmate.git
cd vizzie-deskmate
npm ci
npm run package:connector
npm run figma:dev
```

在 Figma 桌面版选择 **Plugins → Development → Import plugin from manifest**，导入仓库里的 `output/figma-dev/manifest.json`。然后在 **Plugins → Development** 中打开 **VD Dev · 自动连接**。

<a id="connect-zh"></a>

### 连接豆包工作

已经连接过的用户直接打开插件，等待更新完成即可。已有的任务可以先做完。需要修复时，按[连接设置中的提示](docs/guide.md#更新连接器)操作。

首次连接时，Windows x64 和未提供安装包的 Apple 芯片 Mac 都可以通过豆包工作连接。若 Mac 显示「允许连接」，先核对电脑上两处数字是否一致。仅在面板显示「下载 Mac 安装包」时才使用该入口。

1. 在 Figma 插件里点 **复制安装指令**，保持插件打开。
2. 在豆包工作里点 **新工作任务**，粘贴并发送一次。按提示授权或扫码登录。豆包工作会安装本机连接器，插件会自动连接。
3. 回到 Figma，选中一个图层，在**插件里**问「这个图层叫什么？宽高是多少？请勿修改画布。」对照右侧属性面板核对结果。

**第一次编辑建议用测试文件。** 新对话优先使用「始终询问」。已有对话保留原权限，可在 **运行设置 → 权限管理** 中更改。

连接器在本机运行。豆包工作可能在线处理选区文字、图层属性、预览和附件，请只使用允许分享的内容。

[导出设计](docs/guide.md#导出设计) · [团队技能](docs/guide.md#团队技能) · [更新](docs/guide.md#更新连接器) · [故障排查](docs/guide.md#遇到问题) · [开发指南](docs/guide.md#vd-dev)

---

<a id="english"></a>

# Vizzie Deskmate

[中文](#chinese) · **English** · [User guide in Chinese](docs/guide.md)

Vizzie Deskmate lets you edit a Figma design by chatting with Doubao Work. Select a layer, describe a change in the plugin, and see it on the canvas. You can keep editing the text, colors, and layout in Figma.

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

Install [Figma Desktop](https://www.figma.com/downloads/) and [Doubao Work](https://www.doubao.com/work) on the same Apple Silicon Mac or Windows x64 PC. Sign in to Doubao Work and open a Figma design file you can edit. Editing and exporting frames require no team skills. The plugin interface is in Chinese.

**If your organization already provides Vizzie Deskmate**, open it in Figma and skip to [Connect to Doubao Work](#connect-en).

<a id="dev-en"></a>

### Install from GitHub

You can build the plugin and local connector from source without downloading anything from [Releases](https://github.com/aj14n/vizzie-deskmate/releases/latest). Make sure you can import development plugins in Figma. The plugin also needs access to the [current file key](https://developers.figma.com/docs/plugins/api/figma/#filekey) to work on the canvas.

Install [Git](https://git-scm.com/downloads) and [Node.js 24](https://nodejs.org/en/download) with npm, then run these commands in a terminal or PowerShell.

```sh
git clone https://github.com/aj14n/vizzie-deskmate.git
cd vizzie-deskmate
npm ci
npm run package:connector
npm run figma:dev
```

In Figma Desktop, choose **Plugins → Development → Import plugin from manifest** and select `output/figma-dev/manifest.json` in the repository. Then open **VD Dev · 自动连接** under **Plugins → Development**.

<a id="connect-en"></a>

### Connect to Doubao Work

If you have connected before, open the plugin and let it update. You can finish an active task first. Use **连接设置** (Connection settings) if you need to repair the connection.

For first use on Windows x64 or Apple Silicon Macs without a download button, follow the steps below. On a Mac, use the installer only if the plugin offers it. If prompted to allow a connection, check that the numbers match before approving.

1. In the Figma plugin, click **复制安装指令** (Copy installation instructions). Keep the plugin open.
2. In Doubao Work, click **新工作任务** (New task). Paste the instructions and send them once. Follow any permission or QR sign-in prompts. This installs the local connector that links Figma to Doubao Work.
3. Once connected, select a layer in Figma. In the **plugin chat**, send “What’s the name, width, and height of this layer? Leave the canvas unchanged.” Compare the reply with Figma’s properties panel.

**Try your first edit in a test file.** New chats use **始终询问** (Always ask) when available. Existing chats keep their permission settings. You can change them in **运行设置 → 权限管理** (Run settings → Permissions).

The connector runs on your computer. Doubao Work may process selected text, layer properties, previews, and attachments online. Only share content you have permission to send.

---

## 许可证与署名 · License and credits

[MIT](LICENSE) · [上游署名 / Attribution](NOTICE.md) · [第三方声明 / Third-party notices](THIRD_PARTY_NOTICES.md)

Vizzie Deskmate adapts build and interface code from [FigCC](https://github.com/aj14n/FigCC/tree/49ea5c744ad8e104e139776cb9a51a4a2fc17eac), based on [FigClaw](https://github.com/PavelLaptev/FigClaw) by Pavel Laptev.
