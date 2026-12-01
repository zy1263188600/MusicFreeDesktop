---
name: musicfree-dedup-similarity
description: MusicFreeDesktop 本地音乐去重与相似歌曲功能的长期上下文、调研结论和实施方案。当任务涉及去重弹窗（DuplicateMusicModal）、相似歌曲检测、音频指纹（audioFingerprint/fpcalc）、播放缓存、下载相似提示、播放队列相似标识、本地库比对时，必须使用本 skill，先读再动手，避免重复调研和破坏既有约定。触发词：去重、相似、相似度、重复歌曲、播放缓存、下载提示、队列标识、DuplicateMusicModal、audioFingerprint、fpcalc、hamming、本地音乐。
---

# MusicFreeDesktop 去重 / 相似歌曲功能记忆库

本 skill 记录两件事：

1. 已完成并验证过的去重进度 UI 改动（均已提交，见「当前工作区状态」）。
2. 下一步要大改的「被动相似检测」需求的完整调研与设计方案。

**使用方式**：涉及上述任何主题时，先通读本文件，再决定改哪里。不要重新做一遍播放链路、下载链路、指纹接口的调研——结论都在下面。实施前先和用户确认「待确认决策」里的 4 个点。

## 仓库与工作区状态

- 仓库：`C:\code\MusicFreeDesktop`
- 最近提交：`d0e48a9 音纹计算与对比进度合并为单调进度条`
- 去重相关改动均已提交（工作区只剩用户自己的 `.gitignore` 修改，不要动）：
  - `0e314dc 修复去重试听条吸底遮挡版本组`
  - `39e0439 删除试听中的歌曲后自动续播下一首`
  - `d0e48a9 音纹计算与对比进度合并为单调进度条`
- 这些提交连同此前的「去重弹窗进度区位置统一」「音纹按钮合并」「删除就地确认」「对比渐进出结果」「试听迷你播放条」「本地歌曲完整数据回退」一起构成当前实现，已完成 eslint / prettier / tsc 验证，**不要回退**。

### 2026-12 播放缓存分支（与本文件原有去重分支分开）

- 分支：`feat/play-cache-proxy`
- 已提交：
  - `ee14383 feat(player): 新增播放缓存代理，播放与下载复用同一份流量`
  - `ccdabfd feat(player): 播放缓存支持音源过期刷新与下载完整性校验`
  - `1968a40 fix(player): 缓存代理并发 probe 按 key 串行化，避免重复拉首块`
- 播放设置缓存占用行的「查看歌曲缓存」弹窗已实现（提交 `06e85af` + `fa7b6d8`，待实机验证）。
- **音纹自动接入播放缓存已实现（2026-12，见「九」）**：前 120 秒块齐后自动比对本地库，播放条展示结果，下载前提示。
- 原有「旁路播放缓存（双倍流量）」方案已被实际实现取代，见「七」。

---

## 一、已完成：去重弹窗进度区统一

### 问题

切换去重弹窗的四个模式标签（音纹 / hash / 标签 / 文件名）时，进度条一会儿在操作按钮上方、一会儿在下方。

根因有两层：

1. 当前 tab 的进度（`mainProg`）渲染在按钮行下方，其他 tab 的后台任务（`__bg-task`）却渲染在按钮行之前，而音纹行与非音纹行的按钮行渲染顺序不同，导致相对位置翻转。
2. 音纹操作行元素多、会换行，其他模式只有一行，即使顺序统一，进度条的绝对 Y 坐标仍会跳。
3. 附带 bug：音纹 tab 计算指纹时，同一个任务会同时以「主进度条」和「后台任务条」渲染两次。

### 改法

- 删除 `mainProg` 单独块与 `__bg-task` / `__bg-bar` 两套样式。
- 新增统一的 `runningTasks`（`scanState.scanning` 全量），渲染在**模式 TabBar 正下方、操作行上方**的 `__tasks` 容器里，位置完全不随 tab 切换变化。
- 每行结构统一：模式名 + 阶段 + `done/total` + 6px 进度条 + 取消按钮；行高 `min-height: 28px`，多任务间 `gap: var(--space-1-5)`。
- 当前 tab 对应的任务 key 为高亮项（`mainProgKey`），其余任务加 `is-background`（`opacity: 0.6`），只淡化、不改行高。
- 任务按**启动先后**排序（`startedAt` 升序，最早启动的在最上面、最新启动的追加在最下面），音纹任务不再固定排第一；同一任务刷新进度时保留首次 `startedAt`，不会因进度更新换位。`startedAt` 由 `store.ts` 的 `setScanProgress` 自动维护，调用方无需传。
- 音纹的 `__footnote` 移到进度区之后；error 保持在进度区之后。

### 关键代码现状

- 派生状态在 `DuplicateMusicModal/index.tsx`：
  ```ts
  const audioRun = findAudioRun();
  const mainProgKey = mode === 'audio' ? audioRun?.key : currentKey;
  const runningTasks = Object.entries(scanState.scanning).sort(
      ([, a], [, b]) => (a.startedAt ?? 0) - (b.startedAt ?? 0),
  );
  ```
- `FingerprintScanProgress` 含 `startedAt`；`setScanProgress(key, prog)` 的入参类型为 `Omit<FingerprintScanProgress, 'startedAt'> | null`，内部首次写入时补 `Date.now()`，后续更新沿用旧值。
- 渲染顺序：`toolbar` → `__tasks` → `action-row` / `audio-row` → `footnote` → `error` → `assist` → `results`。
- 样式在 `index.scss` 的 `&__tasks` / `&__progress` / `&.is-background`。

### 验收

- 四个模式标签来回切，进度区位置不动；只有高亮/淡化变化。
- 同时跑多个模式时，进度行统一按启动先后排列：先启动的在上，最新启动的在最下面（音纹不特殊）。
- 音纹计算任务只出现一行。
- `npx prettier --check`、`npx eslint`、`npx tsc --noEmit -p tsconfig.json` 全部通过。

### 追加改动（2026-11-13）

- **音纹按钮合并**：移除独立的「对比/重新对比」按钮；音纹 tab 主按钮统一为「计算」（`duplicate_compute`，文案已从「计算音纹」改为「计算」），点击执行 `compute-new` 后自动对比，结果直接写入 `groupsByKey[currentKey]`。`compute-all`（重算所有音纹）同样算完自动对比。清空指纹缓存按钮保留。
- 音纹任务 key 统一为 `currentKey`（`audio|阈值`），不再使用 `audio-compute`，进度行与结果 key 一致。
- **文案**：`duplicate_mark_version` 改为「标记为不同版本」（zh-TW：標記為不同版本；en-US：Mark as different version）。
- **删除改为列表内两步确认**：点击「删除选中文件」不再弹 `ConfirmModal`，改为把助手行替换为 `__delete-confirm` 内联确认条（`role="alert"`），选中行加 `is-pending-delete`（浅红底 + 左侧红条）。确认后原地更新当前 `groupsByKey`，只移除已删除项，不重建整个列表；分组 key 用 `g.ids.join('|')` 保持稳定，滚动位置不跳。
- 确认条出现时改动勾选会自动退出确认态；切换 tab、清空缓存、重算全部会清空确认态；删除中禁用扫描与清缓存入口。
- 确认条内按钮比 `size="sm"`（32px）再小一号：高 28px、水平 padding 8px，避免撑满确认条；确认条本身仍保持 32px 高，列表不跳动。
- **音纹对比阶段渐进出结果**：`runDuplicateScan` 新增可选 `AudioScanHooks`（`onCompareStart` / `onCompareProgress` / `onGroup`）。计算阶段仍只报指纹进度；进入对比后先清空上轮结果、切到 `phase: 'compare'`，然后每发现一组立即 `setScanGroups` 追加。对比用 scan.ts 内部新增的 `groupBySimilarityIncremental`（复制公共 `groupBySimilarity` 的贪心逻辑，约每 16ms 让出主线程、可取消）；组一旦形成即为最终结果，不会后续合并，因此可安全增量展示。公共 `groupBySimilarity` 未改动。
- 对比中且暂无结果时，结果区显示 `duplicate_compare_hint`（"正在对比音纹，发现重复会立即显示…"），不显示"暂无重复歌曲"空态。
- **独立试听播放器**：`usePreviewPlayer.ts` 新建独立 `HTMLAudioElement`，只播放当前标签去重结果中的本地文件（`groups.flatMap(g => g.items)` 作为本轮队列），完全不读写主播放器队列。迷你条 `MiniPlayer.tsx` 改为受控展示，只显示试听状态；没有试听会话时返回 null，不再显示外部正在播放的歌。点击试听、播放/暂停、下一首、拖动进度都在这个独立播放器内完成；文件加载失败只显示「播放失败 / 无法播放此文件，可能已移动或损坏」，不自动切歌。
- **与主播放器互斥**：开始试听时若主播放器在播放/缓冲则先暂停并记住状态；试听期间若主播放器被其他入口恢复，则暂停试听并放弃恢复标记；切换标签或音纹阈值、删除、清空缓存、关闭弹窗时调用 `preview.stop()`，停止试听并恢复主播放器原先的播放状态。
- 列表行高亮 `is-previewing` 改为跟随独立试听器的当前曲目（`preview.state.current?.key`），不再跟随主播放器。
- 旧的 `previewKey` + `trackPlayer.playMusic` 试听路径已移除。主播放器的 `playMusic` 本身确实不替换队列（已在则跳转，否则 append 到队尾），但去重试听不再依赖它。
- 新增 i18n：`duplicate_previewing`、`duplicate_preview_paused`、`duplicate_preview_failed`、`duplicate_preview_error`。
- **本地歌曲试听/播放崩溃修复**：本地歌只存在 `local_music` 表，`music_items` 可能没有记录，`musicSheet.getRawMusicItem` 原来返回 null，`playIndex` 退回无 `url` 的 slim，localPlugin 的 `addFileScheme(undefined)` 触发 `startsWith` 崩溃。现在 `musicSheet` 对 `platform === '本地'` 回退查 `local_music` 并补 `url`（`pathToFileURL`）、`localPath`、`fileSize`；IPC `GET_RAW_MUSIC_ITEM(S)` 与 `getMusicItemProvider` 共用该逻辑。`localPlugin.getMediaSource` 对缺失 `url` 返回 null 兜底。
- 音纹操作行最终形态：`[计算] [清空指纹缓存] 阈值 [Select]`；下一行合并显示 `指纹缓存占用: X · 指纹只需计算一次，再次对比将直接复用`。「重算所有音纹」按钮及其 i18n key 已删除。

### 追加修复（2026-11-13，已提交）

- **试听条不再吸底遮挡版本组**：`__mini-player` 原先在 `.duplicate-music-modal` 内部且 `position: sticky; bottom: 0`，吸附在 `.modal__body` 滚动容器底部时会盖住结果区最后的「版本组：建议保留」行。现在 MiniPlayer 移入 `Modal` 的 `footer`，由 `__footer` wrapper 纵向排列（试听条 + 关闭按钮），删除 sticky，固定在弹窗底部、不参与滚动。只有存在试听会话时才通过相邻选择器拉开与按钮行的间距。
- **删除试听中的歌曲自动续播**：`usePreviewPlayer` 新增 `removeItems(removedKeys)`。当前试听曲被删时，按原队列顺序往后找第一首未删除的曲目（找不到再往前找），并保持原来的播放/暂停状态；其他曲目被删只更新队列与 `hasNext`，不打断播放；队列删空才 `stop()` 并恢复主播放器。`playItem` 新增 `autoplay` 参数（默认 true）并忽略快速切歌产生的 `AbortError`，避免误报播放失败。删除流程不再无条件 `preview.stop()`。
- **音纹进度条按阶段独立**（2026-11-13 调整，取代此前的单调合并方案）：`scanProgressPercent(prog)` 一律按当前阶段 `done/total` 映射 0–100%，计算完成进入对比时进度条重置；进度行文案由 `formatProgressLabel` 生成——音纹任务在计算阶段显示「计算音纹」、对比阶段显示「对比文件」（`duplicate_phase_audio_compute` / `duplicate_phase_audio_compare`），其他模式仍为「模式名 + 阶段名」。

---

## 二、待实施需求：被动相似检测

### 用户原话（2026-10/11 会话）

> 现在这个去重代码是主动触发的，能否在歌单里面的缓存（也就是开始播放各个源的时候，不要改变播放器原本去读取源的逻辑，仅在播放器自己缓存了一个完整歌曲的时候触发）去计算一下和本地库中是否存在相似，并标识在播放列表中。下载的时候弹窗提示一下已经存在相似歌曲、相似度，还在弹窗中提供播放和添加到下一曲中，方便用户鉴别。

### 需求拆解

1. 不再只靠手动打开去重弹窗，改为被动检测。
2. 触发条件：播放取源后**已有完整本地文件**时才检测；没有就不额外下载、不改播放取源。
3. 检测结果标识在播放列表（队列行）。
4. 下载时提示已存在的相似歌曲 + 相似度。
5. 提示弹窗内提供「播放」和「添加到下一曲」。

### 必须知道的事实（已调研，勿重复）

- **（2026-12 更新，旧结论作废）播放器现在有按块播放缓存**：
  - `requestForwarder` 已从纯转发代理升级为播放缓存代理；播放、下载、音纹可共享同一份字节。
  - 缓存按 512KB 分块存放在 `userData/play-cache/<sha1(cacheKey)>/pieces/*.piece`，meta 记录 totalBytes / contentType / etag / received / complete / lastAccess。
  - 播放所有 http(s) 直链统一走代理；HLS 仍直连不缓存；下载走同一代理，已缓存块零回源。
  - 签名 URL 过期（401/403/410）会由主进程重新 `getMediaSource` 刷新，30s 冷却 + in-flight 去重 + 同音质校验。
  - 完整实现与音纹接入约束见「七」。
- **历史链路（旧结论，仅作背景）**：`trackPlayer/index.ts` → `resolveSource` → `audioController.setTrackSource` 仍是流式播放；`systemUtil.getCacheSize/clearCache` 是 Chromium HTTP 缓存，不是完整歌曲文件。
- **播放优先用本地文件**：`trackPlayer.tryLocalSource()`（`index.ts:739-763`）通过 `downloadManager.isDownloaded()` 取路径，文件不存在会清理下载记录。
- **下载完成后的最终路径只能在完成事件里拿**：
  - `addTask` 返回的 `filePath` 不含扩展名；扩展名由响应 `Content-Type` 决定，同名还会加 `(1)`。
  - 完成事件 `completed` 的 `event.task.filePath` 才是最终路径；权威存储是 `media_meta.downloadData.path`。
- **播放队列项是 slim**：`IMusicItemSlim` 只有 platform/id/title/artist/album/duration/artwork，没有 `localPath`。队列标识必须用 `platform+id` 查映射，或用 `downloadManager.isDownloaded` / `mediaMeta.getMeta`。
- **指纹接口现状**（`src/infra/audioFingerprint/`）：
  - renderer：`checkBinary` / `calculateFingerprint` / `getFileHash` / `getCacheInfo` / `clearCache` / `pruneCache` / `loadMarks` / `saveMarks`。
  - **没有** `queryFingerprint` / `compare` / dry-run；`calculateFingerprint` 未命中会无条件写缓存。
  - 缓存文件 `fingerprint-cache.json`：`Record<绝对路径, { mtimeMs, size, fingerprint: number[], duration: number }>`，命中条件是路径 + mtime + size 全一致。
  - 版本标记 `version-marks.json`：组签名数组，复用 `detectVersionReason` / `buildVersionSignature`。
- **相似算法**（`src/infra/audioFingerprint/common/fingerprint.ts`）：
  - `hammingSimilarity(a, b, minSimilarity)`：只比较前 min 长度，SWAR popcount。
  - `groupBySimilarity` 是 O(n²)，时长差 > 15s 直接跳过（硬编码，不能传参）。
  - 阈值：strict 0.95 / standard 0.88 / loose 0.80（`scan.ts`）。
  - 版本识别：`detectVersionReason`（keyword / crosslang / cover）。
- **本地库**：
  - 主进程表 `local_music`，renderer 用 `localMusic.getAllMusicItems()`。
  - 两类项：纯本地歌（`platform='本地'`，id=md5(path)）和 App 下载歌（原平台 id，若下载目录被扫描）。
  - 完整项有 `localPath` / `fileSize`；slim 项没有。
- **下载入口只有两处**：
  - `DownloadButton`（`components/business/DownloadButton/index.tsx`）→ `downloadManager.addTask`。
  - 右键菜单 `MusicItemMenu.tsx` → `downloadManager.addTasksBatch`。
  - 目前**没有下载确认弹窗、没有下载中弹窗、下载完成没有全局 Toast**。
- **现成 UI 设施**：
  - `ConfirmModal`（支持 async onConfirm + loading）
  - `Toast`（支持 actionLabel/onAction）
  - `showModal` / `closeModal` + `modals/registry.ts`
  - `Badge` / `Chip`
  - 队列行 `QueueDrawer/index.tsx` 的 `QueueItemRow`，行高固定 48px。
  - `trackPlayer.addNext(items)` 已存在，可直接「添加到下一曲」。
  - 播放相似歌用 `trackPlayer.playMusic(item)`（会打断当前播放）。
  - 定位文件用 `systemUtil.showItemInFolder(path)`。

---

## 三、推荐方案

### 1. 总体架构

新增主进程 infra：`src/infra/similarity/`（common/constant、main/index、preload、renderer）。

放在主进程的原因：本地库、下载记录、指纹缓存、文件系统都在主进程；大库比对不能阻塞 renderer。

职责：

- 构建本地指纹索引（本地库 + 已下载 + 可选播放缓存）。
- 对单个文件/歌曲做相似检测。
- 结果落 SQLite 并推送 renderer。
- renderer 只负责徽标与弹窗。

数据流：

```
播放取源成功（不改逻辑）
  └─ 已有完整文件? ──> similarityManager.checkMusic()
旁路播放缓存完成 ─────> similarityManager.checkFile()
下载完成事件 ─────────> similarityManager.checkFile()
                              │
                              ├─ 读/算目标指纹
                              ├─ 时长预筛 + Hamming 比对
                              ├─ 写 similarity_matches
                              └─ 推送 renderer
                                        │
                          播放队列徽标 / 下载相似弹窗
```

### 2. 数据模型

内存索引项：

```ts
interface IndexedTrack {
    key: string;              // platform+id
    platform: string;
    musicId: string;
    title: string;
    artist: string;
    album?: string;
    duration: number;
    path: string;
    size: number;
    mtimeMs: number;
    fingerprint?: number[];
}
```

来源：`localMusic.getAllMusic()` + `mediaMeta.getAllDownloaded()`（+ 可选播放缓存）。同路径只保留一条，按 `platform+id` 去重。

SQLite 新表 `similarity_matches`：

```sql
source_platform, source_music_id,
similar_platform, similar_music_id,
similarity REAL,
match_type TEXT,        -- audio / tag / filename
version_reason TEXT,    -- keyword / crosslang / cover / null
updated_at INTEGER,
PRIMARY KEY (source_platform, source_music_id, similar_platform, similar_music_id)
```

只存 ≥ 0.80；UI 默认展示 ≥ 0.88；每首歌最多保留 top 3。

renderer atom：

```ts
similarityByKeyAtom: Map<string, SimilarityMatch[]>
similarityIndexingAtom: { running, done, total }
```

启动拉全量，之后走 IPC 增量事件。

### 3. 算法

- 复用 `hammingSimilarity` / `decodeFingerprint`，不重复实现。
- 排除自身：同 `platform+id` 或同路径。
- 时长预筛 `|Δduration| <= 15s`，再算 Hamming。
- ≥ 0.80 记候选，≥ 0.88 默认提示。
- `detectVersionReason` 标注「疑似版本差异」；用户手动标记过的版本组降级，不主动弹窗。
- 无 fpcalc 时降级为 title/artist/filename 匹配，不显示百分比，只显示「同名/同标签」。

### 4. 触发时机

- **播放**：`trackPlayer` 取源成功后，若已有完整本地文件 → `checkMusic()`，fire-and-forget，不 await，不阻塞播放；没有完整文件就不检测。
- **播放缓存完成**（可选阶段）：缓存服务发事件 → `checkFile()`。
- **下载完成**：监听 `completed` → 用最终 `filePath` → `checkFile()` → 命中则弹窗。只提示，不自动删除、不阻止下载。
- **下载前**（可选轻量预检）：只查已有结果或做元数据预检；不要为了检测临时拉整曲。
- **手动去重弹窗**保留，作为全库扫描入口。

### 5. 播放列表标识

- `QueueDrawer/index.tsx` 的 `QueueItemRow` 标题行右侧加 `SimilarityBadge`。
- 徽标：小图标 + `≈92%`，warn 色；hover 展示相似歌名；点击打开 `SimilarMusicModal`。
- 同一组件可复用到 `SongTable` 的 `statusColumn`，覆盖歌单页 / 本地音乐页。
- 队列行高 48px 不变。

### 6. 下载相似弹窗

新增 `DownloadSimilarModal`，注册到 `modals/registry.ts`。

内容：

- 标题：发现 N 首相似歌曲，最高 X%。
- 每项：标题 - 歌手、时长、文件大小、相似度、版本提示；操作「播放」「加入下一曲」「定位」。
- 底部：下载前为「继续下载 / 取消」；下载完成后为「关闭 / 删除刚下载的文件」。
- 同一目标歌只弹一次；批量下载合并为一条提示，避免弹窗轰炸。

### 7. 可选：旁路播放缓存（2026-12 已被缓存代理取代，见「七」）

- 新增 `playCacheManager`，独立于 trackPlayer。
- `resolveSource` 返回后 fire-and-forget 调用，不改返回值、不 await。
- 跳过本地文件、已下载、m3u8/加密流；只缓存直链音频。
- 写入 `userData/play-cache/`，临时文件 + rename；带原 source 的 headers/UA。
- 单并发、单曲大小上限、总量上限、LRU 清理，设置页可开关/清空。
- 缓存路径记 `media_meta.playCacheData` 或新表 `play_cache`。
- 失败静默，不影响播放。

### 8. 性能与边界

- 指纹计算独立低优先级队列（1–2 并发），与手动去重扫描共享锁。
- 本地索引启动后延迟构建（约 30s），本地库变化增量更新。
- 大库用 duration 分桶 + 15s 预筛。
- 同一首歌重复播放只检测一次（in-flight Map）。
- 下载目录被扫描进本地库时排除自身。
- 文件删除 / 缓存清理 / 本地库删除 → 清理匹配记录。
- 无 fpcalc、文件损坏、权限不足 → 降级或静默。

### 9. 分阶段落地

| 阶段 | 内容 | 改动量 |
| --- | --- | --- |
| P0 | `similarity` infra、SQLite 表、IPC、指纹索引、check API | 中 |
| P1 | 播放队列徽标 + `SimilarMusicModal` + 全量结果同步 | 中 |
| P2 | 下载完成事件 → 相似弹窗 | 小 |
| P3 | 下载前轻量预检（元数据匹配） | 小 |
| P4 | 旁路播放缓存 + 设置项（可选） | 大 |
| P5 | 性能优化、清理策略、批量提示 | 中 |

建议先做 P0–P2；确认体验后再做 P4。

---

## 四、待用户确认的 4 个点

实施前必须确认：

1. 是否新增旁路播放缓存？**已决策：不再新增双倍流量的旁路缓存，采用 `requestForwarder` 按块缓存代理；播放/下载共享同一份字节。** 音纹接入的流量策略（默认不补拉前 120 秒）见「七」。
2. 下载弹窗时机：推荐「下载完成后」给精确相似度，「下载前」只做轻量元数据预检。
3. 标识范围：只标播放队列，还是歌单列表 / 本地音乐列表也标？
4. 提示策略：默认阈值 0.88、只提示不阻止下载；是否在设置里提供阈值和开关？

---

## 五、实施注意事项（踩坑清单）

- **不要改播放取源逻辑**：`resolveSource` 的返回值、音质回退、`tryLocalSource` 全部保持原样；检测只能旁路。
- **不要 await 检测**：播放路径上加任何 await 都会拖慢起播。
- **下载路径不要提前拼**：扩展名和重名后缀在下载完成后才确定。
- **队列项没有 localPath**：用 `platform+id` 查相似映射或 `isDownloaded`。
- **`toScanItems` 会丢弃无 localPath 的项**：在线歌没有本地文件时不能走现有 `runDuplicateScan`。
- **`groupBySimilarity` 硬编码 15s 容差**：需要自定义容差就自己写候选筛，不要改公共函数破坏手动去重。
- **`calculateFingerprint` 未命中会写缓存**：这是现有行为；如要 dry-run 需给 main handler 加 `noCache` 参数。
- **版本标记要尊重**：用户手动标记过的组不要反复弹「重复」。
- **节流弹窗**：批量下载/连续播放时合并提示。
- **i18n**：新文案加到 `res/lang/zh-CN.json`、`zh-TW.json`、`en-US.json`，键名遵守现有 `local_music.duplicate_*` 风格。
- **样式规范**：BEM + 全局 SCSS，状态类用 `is-*`，主题色用 CSS 变量。
- **验证**：改完跑 `npx prettier --check <files>`、`npx eslint <files>`、`npx tsc --noEmit -p tsconfig.json`。

---

## 六、关键文件索引

| 主题 | 路径 |
| --- | --- |
| 播放编排 | `src/renderer/mainWindow/core/trackPlayer/index.ts` |
| 音频控制 | `src/renderer/mainWindow/core/trackPlayer/audioController.ts` |
| 播放队列 | `src/renderer/mainWindow/core/trackPlayer/playQueue.ts` |
| 队列 UI | `src/renderer/mainWindow/components/layout/QueueDrawer/index.tsx` |
| 歌单表格 | `src/renderer/mainWindow/components/business/SongTable/index.tsx` |
| 下载按钮 | `src/renderer/mainWindow/components/business/DownloadButton/index.tsx` |
| 歌曲右键菜单 | `src/renderer/mainWindow/components/business/contextMenus/MusicItemMenu.tsx` |
| 下载主进程 | `src/infra/downloadManager/main/index.ts` |
| 下载写文件 | `src/infra/downloadManager/main/downloadTask.ts` |
| 下载 renderer | `src/infra/downloadManager/renderer.ts` |
| mediaMeta | `src/infra/mediaMeta/main.ts`、`renderer.ts` |
| 指纹主进程 | `src/infra/audioFingerprint/main.ts` |
| 指纹算法 | `src/infra/audioFingerprint/common/fingerprint.ts` |
| 指纹 WASM 源 | `src/infra/audioFingerprint/common/hamming.wat` |
| 指纹 WASM 加载/比对 | `src/infra/audioFingerprint/common/hammingWasm.ts` |
| WASM 生成脚本 | `scripts/build-hamming-wasm.mjs` |
| 指纹 renderer | `src/infra/audioFingerprint/renderer.ts` |
| 去重弹窗 | `src/renderer/mainWindow/components/business/modals/DuplicateMusicModal/index.tsx` |
| 去重扫描 | `src/renderer/mainWindow/components/business/modals/DuplicateMusicModal/scan.ts` |
| 去重状态 | `src/renderer/mainWindow/components/business/modals/DuplicateMusicModal/store.ts` |
| 本地库主进程 | `src/infra/localMusic/main/index.ts` |
| 本地库 renderer | `src/infra/localMusic/renderer.ts` |
| 本地库 store | `src/renderer/mainWindow/pages/LocalMusicPage/store.ts` |
| 数据库迁移 | `src/infra/database/main.ts` |
| 弹窗注册 | `src/renderer/mainWindow/components/business/modals/registry.ts` |
| 主进程初始化 | `src/main/index.ts` |
| 播放缓存代理 | `src/infra/requestForwarder/common/cacheProxy.ts` |
| 播放缓存存储 | `src/infra/requestForwarder/common/cacheStore.ts` |
| 缓存 key 规则 | `src/infra/requestForwarder/common/cacheKey.ts` |
| 代理 worker | `src/infra/requestForwarder/worker.ts` |
| 代理主进程/IPC | `src/infra/requestForwarder/main.ts`、`preload.ts`、`renderer.ts` |
| 设置页缓存管理 | `src/renderer/mainWindow/components/business/modals/CacheModal/index.tsx` |

---

## 七、播放缓存 × 音纹接入（2026-12，交给另一个会话设计执行）

> 本节是播放缓存现状与音纹接入的交接记录。不要重新调研 fpcalc 默认 120 秒、m4a moov、缓存目录结构、播放/下载复用链路。

### 7.1 已实现的播放缓存

分支 `feat/play-cache-proxy`，提交 `ee14383` / `ccdabfd` / `1968a40`。

- `requestForwarder` 从纯转发代理升级为按块缓存代理。
- 缓存 key：`platform + \u0001 + id + \u0001 + quality`（`common/cacheKey.ts` 的 `buildPlayCacheKey` / `parsePlayCacheKey`）。
- 目录：`userData/play-cache/<sha1(cacheKey)>/meta.json + pieces/000000.piece`。
- 块大小 512KB；meta 含 `totalBytes / contentType / etag / lastModified / received[] / complete / createdAt / lastAccess`。
- Range 命中直接读块；缺失块按块回源并写盘；客户端断开停止；不支持 Range 的源降级透传、不建缓存条目。
- 播放：`audioController.setTrackSource` 对所有 http(s) 直链包装代理 URL；HLS 分支保持直连不缓存。
- 下载：`downloadTask.execute` 动态把 URL 换成同一代理 URL（不持久化代理 URL），已缓存块零回源；保留独立 `.temp` + `finish` + `rename`。
- URL 过期：回源 401/403/410 时向主进程要新音源（`refresh-source`），30s 冷却 + in-flight 去重 + 同音质校验；新 URL 存 worker 内存 override，后续 Range 直接使用。
- 下载完成校验：字节数必须匹配 `totalBytes` / `downloadedBytes`，坏临时文件删除。
- 并发：同一块 `fetchPieceDedup`；未命中时的 probe + 建条目 + 写首块用 per-key Promise 锁（`withCacheKeyLock`）串行化。
- 缓存管理页：已实现（提交 `06e85af`，待实机验证），见 7.6。

### 7.2 音纹接入的硬约束

- **fpcalc 默认只算 120 秒**：`src/infra/audioFingerprint/main.ts` 的 `runFpcalc` 只传 `-json -raw <file>`，没有 `-length`；实测 240 秒文件不传参数仍只输出前 120 秒的 948 项指纹，传 `-length 240` 才 1917 项。
- 本地库现有指纹也是前 120 秒，因此播放侧只需要缓存 **从 0 开始的前 120 秒连续字节**，不需要整曲。
- 缓存是分块 `.piece` 文件，不能直接给 fpcalc；必须按顺序拼成 `preview-120.bin` 一类的前缀文件。
- 只有 `[0, 120s]` 连续块齐全才算样本有效；不足时标记「样本不足」，不要用短指纹下结论。
- 当前缓存 meta **没有 duration**；需要新增 duration（播放来自 `musicItem.duration`，下载来自 `task.musicItemRaw.duration`），或者用总字节/时长估算前 120 秒字节。
- `prefixBytes ≈ min(totalBytes, ceil(totalBytes * 120 / duration * 1.05))`；检查 `received` 覆盖块 `0..floor((prefixBytes-1)/pieceSize)`。
- **m4a/mp4 的 moov 可能在文件末尾**：只有前 120 秒的前缀文件无法解码。P2 建议先支持 mp3/flac/ogg/wav，m4a 跳过或等整曲缓存完整。
- **duration 预筛必须用歌曲元数据时长**，不能用 preview 文件的 fpcalc duration（前缀文件会报告 120 秒或不准）。
- `hammingSimilarity` 是**同位置**逐项比较；本地库指纹也是前 120 秒，所以前缀指纹天然对齐，不需要滑动匹配。若后续要解决前奏偏移，再单独做子串对齐，不要改公共 `groupBySimilarity` 的 15s 硬编码。
- 版本误判用 `detectVersionReason`（keyword / crosslang / cover）兜底；国语/粤语同旋律版本指纹可能仍高，不能只靠时长。

### 7.3 流量策略（默认不额外拉流）

- 默认：**零额外流量**，只在前 120 秒块已经通过正常播放/下载经过代理时计算；不齐就不检测。
- 不是「播放时间满 120 秒」才算：是「前 120 秒字节到齐」。Chromium `preload='auto'` 可能提前缓冲，但不保证；最晚播放头到 120 秒时一定齐。
- 从中间开始播放、或 120 秒内切歌：前 120 秒块不存在，默认不检测（预期行为）。
- 可选设置项（默认关闭）：为检测预取/补拉前 120 秒（约 2-5MB，取决于码率）；只在从 0 开始播放时启用，切歌会浪费这部分流量。
- 不建议为了检测默认预取整曲；用户对流量敏感。

### 7.4 推荐实现链路

1. 缓存 meta 增加 `duration`（或检测时从 `musicSheet` 查）。
2. worker 在 `writePiece` 后检查前缀块是否齐；每个 cacheKey 只触发一次（in-flight + 已算标记）。
3. 拼 `preview-120.bin`（只读已收块，顺序拼接）。
4. 调 fpcalc（默认 120 秒）；前缀不足 120 秒或解码失败 → 样本不足，丢弃。
5. 把 `{ platform, id, quality, fingerprint, duration }` 推给 renderer。
6. renderer 用 `localMusic.getAllMusicItems()` + `audioFingerprint.calculateFingerprint`（命中 `fingerprint-cache.json`）+ `hammingSimilarity` 做单首 vs 本地库比对；duration 预筛用元数据；阈值沿用 0.88 / 0.95。
7. 结果标识：队列行徽标（≈92%）、下载相似弹窗（播放 / 加入下一曲 / 定位）。
8. 后续可迁移到主进程 `similarity` infra（本文件原方案），但 P2 先复用 renderer 的指纹缓存和现有比对逻辑最省。

### 7.5 待另一会话确认

1. 默认是否允许为检测补拉前 120 秒？**推荐不补拉**，只在已缓存时算；需要覆盖中间播放再开设置项。
2. m4a/mp4：**推荐 P2 先跳过**，或等整曲缓存完整再算；不要假设前缀可解码。
3. 比对放 renderer（复用 scan/fingerprint 缓存）还是主进程 similarity infra？**推荐先 renderer**，逻辑短、可直接用现有 `hammingSimilarity` / `detectVersionReason`。
4. 阈值/提示策略沿用现有 0.88（默认提示）/0.95（严格）；版本标记优先，不反复弹「重复」。
5. 缓存管理页完成后，先用它验证前 120 秒块、坏块、单删，再做音纹。

### 7.6 缓存管理弹窗（已实现，提交 `06e85af` + `fa7b6d8`）

- 入口：播放设置最下面「缓存占用」一行的「查看歌曲缓存」按钮，打开 `CacheModal`；不再占用设置页独立 tab。
- 列表复用 `SongTable`，按 `platform+id` 合并多个音质缓存；显示已缓存大小、音质、完整/部分；双击播放（可选）；单首删除（删该歌曲全部音质缓存，带 ConfirmModal）；顶部刷新 / 清空全部。
- 主进程新增 `getCacheEntries()` / `deleteCacheEntries()`（IPC + preload + renderer），worker 新增 `delete-cache` 消息，走 `PlayCacheStore.delete()` 清目录和内存。
- 目的：验证前 120 秒块是否齐、坏块重下、单首删除、清空；为音纹接入提供可视化的缓存状态。

---

## 八、指纹比对性能优化（2026-12，已实现）

### 8.1 WASM SIMD Hamming

- 新增 `src/infra/audioFingerprint/common/hamming.wat`（可读源）+ `hammingWasm.ts`（629 字节 wasm 的 base64 内联 + matcher）。
- `buildFingerprintMatcher(fingerprints)` 把所有指纹平铺进一块 Int32Array，只在构建时写一次 wasm 内存；之后 `compare(i, j, threshold)` 只传偏移量，不再搬运数组。
- 兼容性：运行时 `WebAssembly.validate` 探测。CPU 无 SSE4.1（2011 年前 x86）/ NEON，或 wasm 被禁用，自动回退 `JsPoolMatcher`（逻辑与 `hammingSimilarity` 一致），功能不降级。
- 实测：400 首真实指纹 16490 对，JS 47ms → WASM 11ms（4.1x）；1500 首随机指纹 3.6x；阈值判定 0 不一致。
- 重新生成：`npm i --no-save wabt && node scripts/build-hamming-wasm.mjs`（wabt 不进依赖）。
- `scan.ts` 的 `groupBySimilarityIncremental` 改为接收 matcher，不再直接调 `hammingSimilarity`；公共 `groupBySimilarity` 未动。
- 构建 matcher 后把 `valid[].fingerprint` 置空释放原数组；`scan.ts` 不再需要 `decodeFingerprint`。

### 8.2 批量预检 + 落盘阈值（替代「目录 mtime 整批跳过」）

- **目录 mtime 不能用来跳过文件校验**：修改文件内容不会更新所在目录的 mtime，只有增删/改名才会。按字面实现会漏掉「原地改写 / 重编码」的文件，所以没有做。
- 实际落地：
  - 主进程新增 `IPC.PREFLIGHT`：一次 IPC 并发 32 路 stat，返回 `{ hits, misses, errors }`；命中的指纹一次性回传，renderer 完全跳过这些文件的 fpcalc 和后续 IPC。
  - `scan.ts` 先 preflight，命中/错误项直接记账，只有 `misses` 走 `PQueue(8)`；preflight 抛错时降级为原来的逐文件流程。
  - 命中项进度一次性推进，避免上千次同步 jotai 更新。
  - `flushCacheFile` 阈值 50 → 300（缓存是全量 JSON，本机 13.5MB，50 条一次写放大严重）。
- 实测本机 1387 首 / 13.5MB 缓存：`structuredClone` 42ms；二次扫描从 1387 次 IPC 压到 1 次。
- 结论：本机规模下 Hamming 对比从 ~0.5s 降到 ~0.14s，亚秒级；真正的耗时大头仍是首次 fpcalc（1387 首 × ~200ms / 8 并发 ≈ 35s）。

## 九、播放缓存自动相似检测（2026-12，已实现）

> 对应原「二、被动相似检测」的落地版本。当前在 `dev` 分支（已包含性能版本 `7cec66d` 的 preflight / WASM matcher）。

### 9.1 触发与数据流

- 播放/下载继续走原有缓存代理，取源逻辑未改。
- 代理 URL 新增可选 `duration` 查询参数（秒）：`audioController.setTrackSource` 取 `musicItem.duration`，`downloadTask` 取 `musicItemRaw.duration`；worker 写入 `meta.duration`。旧条目会在下次访问时补写。
- **实际踩坑**：在线歌曲的 `music_items.duration` 可能为 `null`，cache meta 因此没有 duration；`trackPlayer.playIndex` 现在会用队列 slim 的 duration 兜底。
- **播放器回写真实时长**：`audioController` 在 `loadedmetadata` / `durationchange` 拿到 `audio.duration` 后，经 `requestForwarder.setCacheDuration(cacheKey, duration)` → IPC → worker `update-duration` 写入 meta，并清掉该 key 的音纹通知标记重新计算前缀。这样插件 duration 为 null 的歌曲（如 `元力WY/421160377 天然淋浴器`，3:42）不用等整曲 100% 缓存，约到 120 秒对应的字节比例就会触发检测。
- worker 每次写块/命中条目后调用 `maybeNotifyFingerprint`：
  - `PlayCacheStore.getPrefixCoverage(entry, 120)`：按 `总字节 × 120 / duration × 1.06 + 1 块` 计算前缀范围；无 duration 时只有整曲完整才返回；
  - 检查 0..endIndex 块是否全部落盘；
  - `writePrefixFile` 按序拼成 `<entry.dir>/preview-120.<ext>`；
  - 通过 `fingerprint-ready` 消息 → 主进程 `windowManager.broadcast(IPC.FINGERPRINT_READY)` → renderer。
- 事件带 `isFull`：前缀是否覆盖整曲。缺 duration 的完整缓存靠它用 fpcalc 的实际时长兜底。
- 每个 cacheKey 每个 worker 生命周期只通知一次；若先发过部分样本、之后整曲补齐，会补发一次 `isFull` 事件用于失败重试。清空/删除缓存时清理去重集合。
- 播放开始（`audioController.setTrackSource` 走代理时）调用 `requestForwarder.notifyPlaybackStarted(cacheKey)` → worker 清除该 key 的通知标记，若缓存已满足条件立即重新检测。渲染层同时先置 `waiting` 状态。
- m4a/mp4 的 moov 可能在尾部：**只有整曲缓存完整时**才生成前缀；其他格式按 120 秒前缀。
- 不额外拉流：只使用正常播放/下载已经经过代理的字节；从中间开始播放且前缀块不存在时不会触发。

### 9.2 renderer 检测

- 文件：`src/renderer/mainWindow/core/similarity/`
  - `types.ts`：`ISimilarityMatch` / `ISimilarityState`
  - `store.ts`：`similarityByKeyAtom`，按 `platform+id` 保留会话结果；`useSimilarityState`
  - `checker.ts`：单曲检测
  - `index.ts`：`similarity.setup()`，在 `bootstrap/mainWindow.ts` Phase 2.5 注册
- 检测流程：`audioFingerprint.calculateFingerprint(previewPath)` 得到目标指纹 → 本地库预筛（**标题+歌手归一化后完全一致的始终保留**；其余按时长差 ≤30s，插件时长可能偏差十几秒）→ `preflight` 批量取缓存命中 → miss 用 `PQueue(4)` 跑 fpcalc → `buildFingerprintMatcher([target, ...candidates])` 后逐首 `compare(0, i, 0.80)` → ≥0.88 保留，最多 12 首。
- **起始偏移对齐（被动检测专用）**：在线音源与本地文件常有零点几秒到几秒的起始偏移，同位置比较会把同一首歌从 0.96 打到 0.5。WASM 同位置低于 0.88 时，再用 `bestOffsetSimilarity` 在 ±40 个指纹项（约 ±5s）内逐项搜索。峰值宽度只有约 ±1 项，**不能粗步长搜索**（实测粗搜会选中随机高分而漏掉真正的 0.936）；随机候选有早退，200 首实测约 20ms。实测「坏女孩」在线/本地从 0.59 提升到 0.936。公共 `groupBySimilarity` 不受影响。
- 目标时长优先级：`isFull` 时用 fpcalc 实际时长（最准）→ 歌曲元数据 → 代理参数时长。都拿不到时：部分样本记 `waiting`，完整样本记 `error`（中性，不是红色），不扫全库。
- 状态：`waiting`（缓存未满足 120s）/ `checking` / `done` / `error`。
- `done` 的 `verdict`：
  - `clean`：没有相似歌曲（绿色）
  - `versioned`：相似歌曲全部被 `detectVersionReason` 自动识别或 `version-marks.json` 手动标记为不同版本（黄色）
  - `duplicate`：存在未标记为不同版本的相似歌曲（红色）
- 手动版本标记读取 `audioFingerprint.loadMarks()`，签名按 `|` 拆分后看匹配 key 是否在任一组里。
- 同一首歌同一时间只跑一次；`done` 结果重复广播直接复用（不再区分音质）。
- 版本差异沿用 `detectVersionReason`（keyword / crosslang / cover）。

### 9.3 UI

- `SimilarityBadge`（`components/business/SimilarityBadge`）：放在 PlayerBar 的喜欢/下载按钮之后。
  - `waiting`：中性灰 + 「等待缓存」
  - `checking`：旋转图标 + 「比对中」
  - `done/clean`：绿色 + 「无重复」
  - `done/versioned`：黄色 + `≈92%`
  - `done/duplicate`：红色 + `≈92%`
  - `error`：中性灰 + 「检测异常」，tooltip 带具体错误；**不要用红色**
  - 点击打开 `SimilarMusicModal`
- 检测刚完成（30s 内）且 verdict 为 `duplicate` / `versioned` 时弹一次 Toast（danger / warn），action「查看」打开列表；同一结果不重复弹。
- `SimilarMusicModal`（`components/business/modals/SimilarMusicModal`）：
  - 复用 `DuplicateMusicModal/index.scss` 的组/行/两行标题样式，视觉与去重结果一致；
  - 顶部横幅按 verdict 用红/黄；每行相似度也按 `isVersioned` 用黄/红；
  - 每行显示相似度、自动版本提示、手动「已标记为不同版本」、「本地已有」、试听、定位；试听复用 `usePreviewPlayer` + `DuplicateMiniPlayer`；
  - 从下载按钮打开时显示警示说明与「仍然下载」（duplicate 用危险样式）。
- `DownloadButton`：点击时若该歌已有 `status === 'done' && verdict !== 'clean' && matches.length > 0` 的检测结果，先打开 `SimilarMusicModal`，确认后再 `addTask`；否则保持原逻辑直接下载。
- 结果保存在内存 atom，切歌不丢，供下载按钮读取；应用退出释放。
- Toast 组件新增 `danger` 变体（红色），用于 duplicate 提示。
- **播放进度条缓存层**：worker 在写块/访问条目后广播 `cache-progress`（200ms 节流，完成时必发一次），renderer `core/playCacheProgress/store.ts` 按 `platform+id` 保存；PlayerBar 和全屏播放器的 `ProgressBar` 都把 `receivedBytes/totalBytes` 传给 UIProgressBar 的 `buffered`，样式用 26% brand 色叠在轨道上，tooltip 显示「缓存进度 xx%」。`playback-started` 会强制重发一次进度；CacheModal 删除/清空后调用 `clearPlayCacheProgress()`。

### 9.4 已知实机问题（2026-12 修复）

- **在线歌曲 `meta.duration` 缺失**：`music_items.duration` 可能为 null，代理 URL 带不上时长；缓存完整后旧逻辑按 `payload.duration=0` 直接报错。现在 `fingerprint-ready` 带 `isFull`，整曲样本用 fpcalc 实际时长兜底；`trackPlayer.playIndex/setQuality/resumeFromTruncation/setup` 用队列 slim 的 duration 兜底。
- **进度条 71% 但徽标等待缓存**：进度条是整曲已缓存字节比例，不是秒数；worker 没有 duration 时无法把 120 秒换算成字节，只能等整曲 complete。播放器回写真实时长后即可在约 120 秒对应比例（再加 6% + 1 块余量）触发。
- **同曲起始偏移**：本机缓存里的「坏女孩」（`元力WY/174956`）与本地 `坏女孩-徐良, 小凌.mp3`，同位置相似度只有 0.590，偏移 6 个指纹项后 0.936。被动检测必须做偏移搜索，否则会误判为「无重复」。
- **红色不应表示失败**：`error` 改为中性灰「检测异常」；红色只表示 `duplicate`，黄色表示 `versioned`，绿色表示 `clean`。
- **用户标记后即时变色**：`DuplicateMusicModal.saveManualMarks` 保存后调用 `similarity.refreshMarkedVersions()`，直接重算已有结果的 `isMarkedVersion` / verdict，不重跑音纹。
- **重播复用前缀文件**：worker 在覆盖范围未变时跳过重写 `preview-120.*`，避免刷新 mtime 让目标指纹缓存失效。

### 9.5 验证

- `npx tsc --noEmit -p tsconfig.json`
- `npx eslint`（similarity / requestForwarder / 相关 UI）
- `npx prettier --write`

## 十、维护规则

- 每完成一个阶段，更新「当前工作区状态」和「分阶段落地」的勾选状态。
- 用户确认「待确认决策」后，把结论写进本文件，删掉对应待确认项。
- 新发现的播放/下载/指纹链路事实，追加到「必须知道的事实」，不要只留在对话里。
- 如果实际实现与本文方案偏离，以实现为准并回头更新本文件。
