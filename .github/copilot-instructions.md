<!-- Copilot / AI agent instructions for MusicFreeDesktop -->
# MusicFreeDesktop — AI coding assistant notes

Purpose: give an AI coding agent the minimal, actionable context to be productive in this repo.

- Quick start (local dev)
  - Install deps: `npm install`
  - Run in dev: `npm start` (uses Electron Forge + webpack). For main-process debugging use `npm run dev` which starts with `--inspect-electron`.
  - Package: `npm run make` (electron-forge). `npm run package` produces packaged app.
  - Lint: `npm run lint` (auto-fix) and commits run `lint-staged` via Husky.

- Big-picture architecture
  - Electron app built with Electron Forge + `@electron-forge/plugin-webpack`. Main entry (bundled) is `.webpack/main` (see `package.json` -> `main`).
  - Primary folders:
    - src/main: main process (app lifecycle, window manager, tray, plugins setup)
    - src/preload: preload scripts exposed to renderer
    - src/renderer: React + TSX UI
    - shared: code shared between main and renderer (app-config, plugin-manager, message-bus, service-manager)
    - webworkers: background workers (db-worker, downloader)
  - Important cross-component patterns:
    - Message bus: `shared/message-bus` is used for app-state events. Example: `messageBus.onAppStateChange(...)` in `src/main/index.ts`.
    - AppConfig: central key/value config with dot-separated keys (e.g. `normal.language`, `lyric.enableDesktopLyric`). Use `AppConfig.getConfig` / `setConfig` / `onConfigUpdated`.
    - Plugin architecture: app functionality (search/play/etc) is provided by plugins. Plugin manager is at `shared/plugin-manager/main` and plugin protocol follows Android implementation (see README links).

- Build / native dependency notes
  - Native modules (e.g. `better-sqlite3`, `sharp`) must be built for Electron. When adding native deps, follow Electron native rebuild process (or add them to the Forge/webpack externals pipeline).
  - Webpack configs live under `config/` (`webpack.main.config.ts`, `webpack.renderer.config.ts`, etc.). Modify these when changing bundling behavior.

- Conventions & patterns the agent should follow
  - TypeScript + ESLint enforced. Run `npm run lint` before committing.
  - Use alias `@` / `@shared` imports in source (configured via webpack/tsconfig). Respect existing import style.
  - AppConfig keys are dot-separated strings; prefer reading/writing via `AppConfig` helpers rather than touching storage directly.
  - UI components live under `src/renderer/components` and use CSS/Sass variables—theme packs override via `index.css` + `config.json` (see README theme section).
  - Avoid changing plugin boundaries: most network/file logic lives in `shared/service-manager` and `shared/plugin-manager`.

- Where to look for examples
  - Main lifecycle and message-bus usage: [src/main/index.ts](src/main/index.ts)
  - Window and tray handling: [src/main/window-manager](src/main/window-manager)
  - Preload patterns: [src/preload](src/preload)
  - Plugin manager and service manager: [src/shared/plugin-manager/main](src/shared/plugin-manager/main) and [src/shared/service-manager](src/shared/service-manager)
  - Theme/CSS variables: README theme section and `src/assets` for images

- When editing / testing
  - To test UI changes: run `npm start`, interact with the app windows. Renderer changes are hot-reloaded by the Forge webpack plugin.
  - For main-process changes that touch native modules or webpack config, run a full restart (`npm start`) and rebuild via `npm run make` for packaging.

If anything above seems incomplete or you want deeper examples (e.g. common message-bus events, AppConfig keys list, or plugin API surface), tell me which area and I will expand the file.
