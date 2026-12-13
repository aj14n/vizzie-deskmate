# Attribution notice

Vizzie Deskmate adapts build and interface code from [FigCC](https://github.com/aj14n/FigCC/tree/49ea5c744ad8e104e139776cb9a51a4a2fc17eac). The following notice describes the upstream project. This distribution does not include its promotional images.

## FigCC attribution

FigCC, formerly FigCodex, is a derivative work based on [FigClaw](https://github.com/PavelLaptev/FigClaw), originally created by Pavel Laptev and released under the MIT License.

The original copyright notice is preserved in [LICENSE](LICENSE):

> Copyright (c) 2025 Pavel Laptev

FigCC retains the original project's MIT terms and adds substantial changes, including:

- replacement of the direct Claude API integration with an authenticated local bridge for Codex CLI App Server and the Claude Code Agent SDK;
- pairing-token authentication and loopback-only WebSocket transport;
- automatic review for side-effecting Figma tools and Codex filesystem escalations;
- live provider-specific model, reasoning-effort, and permission selection;
- Figma selection metadata, text context, and rendered visual previews in the composer;
- provider-isolated Codex threads and Claude sessions, cross-file chat history, and migration from legacy FigClaw storage;
- canonical skill packages shared through `.agents/skills` and `.claude/skills` symlinks;
- a macOS LaunchAgent installer for a persistent local bridge;
- a redesigned FigCC interface, dual-provider visual system, and four-circle brand mark;
- additional tests, security contracts, documentation, and Traditional Chinese documentation.

The upstream [FigCC attribution directory](https://github.com/aj14n/FigCC/tree/49ea5c744ad8e104e139776cb9a51a4a2fc17eac/docs/attribution) preserves original FigClaw promotional assets for historical reference.

FigCC is an independent community project. It is not affiliated with, endorsed by, or sponsored by Pavel Laptev, Figma, Anthropic, OpenAI, or their respective affiliates. Figma, Claude, OpenAI, ChatGPT, and Codex are trademarks of their respective owners.
