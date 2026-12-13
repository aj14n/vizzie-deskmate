<a id="english"></a>

# Vizzie Deskmate

**English** · [中文版](#chinese)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20arm64%20%7C%20Windows%20x64-lightgrey.svg)](#quick-start-en)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/en/download)

A Figma Desktop plugin and local connector that bridges your active Figma canvas with your local **Doubao Work** agent—enabling selection inspection, native canvas editing, and design exports.

## Features

- **Canvas Context Reading** — Capture the current file, page, and up to 12 selected layers (metadata, text styles, and visual previews) for your local agent.
- **Structured Canvas Editing** — Create, clone, style, reparent, update text ranges, manage components, and swap image fills via 1–100 validated structured operations (no arbitrary `eval`).
- **Tool Permissions** — New chats default to **Allow all** when supported by Doubao Work. The agent can edit the canvas without asking for confirmation. To review each tool call, select **Always ask** in Run Settings.
- **Native Design Export** — Export layers as `PNG`, `JPG`, `SVG`, or `PDF` with custom scale/dimension constraints and chunked downloads up to 64 MB.
- **Local-First Security** — Loopback-only (`localhost:4322`) bridge with automatic authorization during setup, Figma target-page validation, and per-account session isolation.
- **Managed Lifecycle** — Built-in connector update checks, task-safe restarts, and optional external team-skill configuration (kept outside this public repository).

## Architecture

```text
Figma Desktop Plugin (Svelte UI + Figma Sandbox)
        │  HTTP / WebSocket (localhost:4322, pairing token)
        ▼
Local Connector (Node.js Bridge + MCP Server)
        │  ACP / MCP
        ▼
Local Doubao Work Agent (@bytedance/doubao-cli)
```

<a id="quick-start-en"></a>

## Quick Start

### Prerequisites

- **OS**: macOS (Apple Silicon / `arm64`) or Windows (`x64`)
- **Apps**: [Figma Desktop](https://www.figma.com/downloads/) and a signed-in local Doubao Work account
- **Runtime**: [Node.js 20+ (LTS)](https://nodejs.org/en/download)

### Installation

1. Open **Vizzie Deskmate** in Figma Desktop and click **复制准备指令** (Copy setup instructions).
2. Paste the instructions into a new Doubao Work conversation on the same computer and send them. Complete any sign-in or system permission prompts.
3. Return to Figma. The plugin connects automatically once the installer approves the request.

This flow requires a compatible connector (0.2.20 or later) from [GitHub Releases](https://github.com/aj14n/vizzie-deskmate/releases/latest) or a verified team distribution.

For detailed usage, exports, connector updates, and troubleshooting, see [docs/guide.md](docs/guide.md) (Chinese).

## Development

```bash
npm ci
npm run build              # Build Figma plugin (public-doubao/code.js & public-doubao/index.html)
npm test                   # Run unit tests (node --test)
npm run check              # Build + test
npm run package:connector  # Package connector release archive
npm run figma:dev          # Build an isolated local panel for that archive
```

For local testing, import `output/figma-dev/manifest.json` in Figma Desktop. The dev panel uses a separate plugin ID, private plugin API and port 4332. Rebuild it after changing the connector ZIP. Its setup instructions include a local path. Keep the panel private. See [development options](docs/guide.md#vd-dev) for external team settings and local installers.

To build with your own published or organization Figma Plugin ID without modifying `public/manifest.json`, set `VIZZIE_PLUGIN_ID=<your-plugin-id>` (and optionally `VIZZIE_ENABLE_PRIVATE_PLUGIN_API=1` if your organization plugin uses Figma private APIs).

### Project Layout

```text
src/       Figma plugin sandbox logic & Svelte 5 UI
bridge/    Local HTTP/WebSocket bridge, ACP client & MCP tool server
scripts/   Build, installer, service lifecycle & release packaging scripts
public/    Figma plugin manifest and build outputs
test/      Automated test suite
docs/      User guide
```

## Attribution & License

Vizzie Deskmate reuses parts of the build and UI code from [FigCC](https://github.com/aj14n/FigCC/tree/49ea5c744ad8e104e139776cb9a51a4a2fc17eac), which is derived from [FigClaw](https://github.com/PavelLaptev/FigClaw) by Pavel Laptev. Early promotional assets referenced in `NOTICE.md` can be viewed in the upstream [FigClaw](https://github.com/PavelLaptev/FigClaw) repository.

Licensed under the [MIT License](LICENSE). See [NOTICE.md](NOTICE.md) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full notices.

---

<a id="chinese"></a>

# Vizzie Deskmate · 设计同桌

[English](#english) · **中文版**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20arm64%20%7C%20Windows%20x64-lightgrey.svg)](#quick-start-zh)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/en/download)

连接 Figma 桌面版画布与本机 **豆包工作** Agent 的插件与本地连接器，支持读取选区上下文、编辑原生画布以及导出设计资产。

## 核心特性

- **选区与画布读取** — 读取当前文件、页面及最多 12 个选中图层的属性、文本样式与视觉预览，直接交给本机 Agent 检查或分析。
- **结构化画布编辑** — 通过 1–100 项结构化操作创建、复制、修改样式与排版、编辑文本区间、管理组件及替换图片填充（不执行任意 `eval`）。
- **工具权限** — 在豆包工作支持的情况下，新对话默认「全部允许」，Agent 可以直接修改画布。如需逐次确认工具调用，请在「运行设置」中选择「始终询问」。
- **原生设计导出** — 支持导出 `PNG`、`JPG`、`SVG`、`PDF`，可指定位图倍率或尺寸，分块传输并下载最高 64 MB 的成品文件。
- **本地安全隔离** — 仅监听本机回环地址（`localhost:4322`），支持自动连接授权、目标文件/页面校验与多账号会话隔离。
- **平滑更新与扩展** — 内置连接器更新检测与任务安全重启；支持通过外部配置接入团队技能包（不随公开仓库分发）。

## 工作原理

```text
Figma 桌面版插件（Svelte UI + Figma 沙箱）
        │  HTTP / WebSocket（localhost:4322，本机授权）
        ▼
本机连接器（Node.js 桥接服务 + MCP Server）
        │  ACP / MCP
        ▼
本机豆包工作 Agent（@bytedance/doubao-cli）
```

<a id="quick-start-zh"></a>

## 快速开始

### 环境要求

- **系统**：Apple 芯片 Mac（`arm64`）或 Windows（`x64`）
- **应用**：[Figma 桌面版](https://www.figma.com/downloads/) 与已登录的本机豆包工作账号
- **运行环境**：[Node.js 20 或更新的 LTS 版本](https://nodejs.org/en/download)

### 安装与连接

1. 在 Figma 桌面版打开「设计同桌」，点击 **复制准备指令**。
2. 在同一台电脑的豆包工作新对话中粘贴并发送，按提示完成必要的登录或系统授权。
3. 回到 Figma。准备完成后，插件会自动连接并进入首页。

此流程需要 [GitHub Releases](https://github.com/aj14n/vizzie-deskmate/releases/latest) 或团队可信来源提供 0.2.20 及以上的连接器。

更多关于首次使用、设计导出、连接器更新与故障排查的说明，请查看 [安装、连接与使用指南](docs/guide.md)（[导出设计](docs/guide.md#导出设计) · [更新连接器](docs/guide.md#更新连接器)）。

## 本地开发

```bash
npm ci
npm run build              # 构建 Figma 插件（生成 public-doubao/code.js 与 public-doubao/index.html）
npm test                   # 运行单元测试（node --test）
npm run check              # 执行构建与全部测试
npm run package:connector  # 打包本地连接器发行归档
npm run figma:dev          # 基于上述归档生成独立开发插件
```

在 Figma 桌面版导入 `output/figma-dev/manifest.json` 即可在本机验收。开发版有独立 ID、端口和数据目录。更换连接器安装包后请重建开发版。开发面板含本机路径，仅限本地使用。参见[开发版安装与团队配置](docs/guide.md#vd-dev)。

如需绑定你自己的已发布或组织版 Figma 插件 ID 而无需修改 `public/manifest.json`，可在构建时传入 `VIZZIE_PLUGIN_ID=<your-plugin-id>`（若组织插件需启用 Figma 私有 API，可一并设置 `VIZZIE_ENABLE_PRIVATE_PLUGIN_API=1`）。

### 目录结构

```text
src/       Figma 插件沙箱代码与 Svelte 5 界面
bridge/    本机 HTTP/WebSocket 桥接服务、ACP 客户端与 MCP 工具服务
scripts/   构建、安装助手、后台服务管理与发布打包脚本
public/    Figma 插件 manifest 与构建产物
test/      自动化测试套件
docs/      使用与排查文档
```

## 来源与许可证

Vizzie Deskmate 沿用了 [FigCC](https://github.com/aj14n/FigCC/tree/49ea5c744ad8e104e139776cb9a51a4a2fc17eac) 的部分构建和界面代码，FigCC 源自 Pavel Laptev 创建的 [FigClaw](https://github.com/PavelLaptev/FigClaw)。`NOTICE.md` 中提及的早期宣传图可在上游 [FigClaw](https://github.com/PavelLaptev/FigClaw) 仓库查看。

本项目基于 [MIT 许可证](LICENSE) 开源，详见 [上游署名](NOTICE.md) 与 [第三方声明](THIRD_PARTY_NOTICES.md)。
