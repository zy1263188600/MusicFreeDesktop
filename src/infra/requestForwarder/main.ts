/**
 * requestForwarder — 主进程层
 *
 * 使用 Electron UtilityProcess 管理代理服务器的生命周期：
 * - fork 子进程运行 HTTP 代理
 * - 监控子进程健康，异常退出时指数退避自动重启
 * - 生成访问令牌并下发给 worker，worker 只接受携带该令牌的请求
 * - 通过 IPC 向渲染进程提供连接信息（端口 + 令牌）查询和变更通知
 */

import path from 'path';
import fsp from 'fs/promises';
import type { Dirent } from 'fs';
import crypto from 'crypto';
import { app, ipcMain, utilityProcess } from 'electron';
import type { IWindowManager } from '@appTypes/main/windowManager';
import type {
    IMainMessage,
    IPlayCacheEntryInfo,
    IPlayCacheInfo,
    IRequestForwarderInfo,
    ISourceRefreshResult,
    IWorkerMessage,
} from '@appTypes/infra/requestForwarder';
import appConfig from '@infra/appConfig/main';
import {
    DEFAULT_FINGERPRINT_SECONDS,
    normalizeFingerprintSeconds,
} from '@infra/audioFingerprint/common/constant';
import {
    CACHE_KEY_PARAM,
    DURATION_PARAM,
    IPC,
    PLAY_CACHE_DIR_NAME,
    TOKEN_PARAM,
} from './common/constant';
import { parsePlayCacheKey } from './common/cacheKey';
import { readCacheMetaFiles } from './common/cacheStore';

const MAX_RESTART_COUNT = 5;
const BACKOFF_BASE_MS = 1000;
/** 自动清理间隔 */
const PRUNE_INTERVAL_MS = 10 * 60_000;
/** 最近访问过的缓存不参与清理，避免删掉正在播放的条目 */
const PRUNE_ACTIVE_GUARD_MS = 10 * 60_000;

class RequestForwarder {
    private windowManager: IWindowManager | null = null;
    private worker: Electron.UtilityProcess | null = null;
    private port: number | null = null;
    private isSetup = false;
    private disposed = false;
    private restartCount = 0;
    private restartTimer: ReturnType<typeof setTimeout> | null = null;
    private pruneTimer: ReturnType<typeof setInterval> | null = null;
    private lastProxyUrl: string | null = null;
    private cacheDir: string | null = null;
    /** 由 main/index 注入：用插件重新取源，供缓存代理处理签名 URL 过期 */
    private sourceResolver:
        | ((platform: string, id: string, quality: string) => Promise<ISourceRefreshResult | null>)
        | null = null;
    /** 等待 worker 返回的缓存删除请求 */
    private pendingCacheDeletes = new Map<string, (deleted: number) => void>();
    /** 当前音纹采样时长（秒），与 audioFingerprint 的配置保持一致 */
    private fingerprintSeconds = DEFAULT_FINGERPRINT_SECONDS;

    /**
     * 访问令牌：每次应用启动生成一次，worker 重启时沿用，
     * 使已发出的代理 URL（如正在播放的音频 seek 时的 Range 请求）在重启后依旧有效。
     */
    private readonly token = crypto.randomBytes(32).toString('hex');

    /** worker 脚本路径（与主进程 bundle 同目录） */
    private get workerPath(): string {
        return path.resolve(__dirname, 'requestForwarderWorker.js');
    }

    /**
     * 初始化模块
     * @param windowManager 可选，提供后支持连接信息变更广播
     */
    public setup(windowManager?: IWindowManager): void {
        if (this.isSetup) return;

        this.windowManager = windowManager ?? null;
        this.cacheDir = path.join(app.getPath('userData'), PLAY_CACHE_DIR_NAME);

        // 注册 IPC：渲染进程查询连接信息
        ipcMain.handle(IPC.GET_INFO, () => {
            return this.getInfo();
        });
        ipcMain.handle(IPC.GET_CACHE_INFO, () => this.getCacheInfo());
        ipcMain.handle(IPC.GET_CACHE_ENTRIES, () => this.getCacheEntries());
        ipcMain.handle(IPC.DELETE_CACHE_ENTRIES, (_evt, cacheKeys: string[]) =>
            this.deleteCacheEntries(cacheKeys),
        );
        ipcMain.handle(IPC.CLEAR_CACHE, () => this.clearCache());
        appConfig.onConfigUpdated((patch) => {
            if ('localMusic.fingerprintSeconds' in patch) {
                this.setFingerprintSeconds(patch['localMusic.fingerprintSeconds']);
            }
        });

        ipcMain.on(IPC.PLAYBACK_STARTED, (_evt, cacheKey: unknown) => {
            if (typeof cacheKey === 'string' && cacheKey) {
                this.postToWorker({ type: 'playback-started', cacheKey });
            }
        });
        ipcMain.on(IPC.UPDATE_CACHE_DURATION, (_evt, cacheKey: unknown, duration: unknown) => {
            if (
                typeof cacheKey === 'string' &&
                cacheKey &&
                typeof duration === 'number' &&
                Number.isFinite(duration) &&
                duration > 0
            ) {
                this.postToWorker({ type: 'update-duration', cacheKey, duration });
            }
        });

        const startPrune = () => {
            if (this.pruneTimer) return;
            this.pruneTimer = setInterval(() => {
                void this.pruneCache();
            }, PRUNE_INTERVAL_MS);
            // 首次延迟一分钟，等 appConfig 完成初始化
            setTimeout(() => {
                void this.pruneCache();
            }, 60_000);
        };

        // 启动 worker：utilityProcess 需要 app ready 后才能 fork
        if (app.isReady()) {
            this.spawnWorker();
            startPrune();
        } else {
            app.once('ready', () => {
                this.spawnWorker();
                startPrune();
            });
        }

        this.isSetup = true;
    }

    /** 设置 windowManager（延迟注入） */
    public setWindowManager(windowManager: IWindowManager): void {
        this.windowManager = windowManager;
    }

    /**
     * 注入音源解析器。
     * 缓存代理回源遇到 401/403/410 时用它重新调用插件获取新签名 URL。
     */
    public setSourceResolver(
        resolver: (
            platform: string,
            id: string,
            quality: string,
        ) => Promise<ISourceRefreshResult | null>,
    ): void {
        this.sourceResolver = resolver;
    }

    /** 获取当前代理服务器端口 */
    public getPort(): number | null {
        return this.port;
    }

    /** 获取当前连接信息，代理未就绪时为 null */
    public getInfo(): IRequestForwarderInfo | null {
        return this.port === null ? null : { port: this.port, token: this.token };
    }

    /** 播放缓存目录；未初始化时为 null */
    public getCacheDir(): string | null {
        return this.cacheDir;
    }

    /**
     * 构建代理 URL（主进程侧）。
     * 供下载器、指纹等主进程客户端复用；渲染进程使用同名方法。
     * duration 会写入缓存 meta，供 worker 计算前 120 秒音纹前缀。
     */
    public buildProxyUrl(
        url: string,
        headers?: Record<string, string>,
        cacheKey?: string,
        duration?: number,
    ): string {
        if (this.port === null) return url;
        try {
            const protocol = new URL(url).protocol;
            if (protocol !== 'http:' && protocol !== 'https:') return url;
        } catch {
            return url;
        }

        const params = new URLSearchParams();
        params.set(TOKEN_PARAM, this.token);
        params.set('url', url);
        if (headers && Object.keys(headers).length > 0) {
            params.set('headers', JSON.stringify(headers));
        }
        if (cacheKey) {
            params.set(CACHE_KEY_PARAM, cacheKey);
        }
        if (duration && Number.isFinite(duration) && duration > 0) {
            params.set(DURATION_PARAM, String(duration));
        }
        return `http://127.0.0.1:${this.port}/?${params.toString()}`;
    }

    /** 向 worker 发送代理配置更新 */
    public updateWorkerProxy(proxyUrl: string | null): void {
        this.lastProxyUrl = proxyUrl;
        this.postToWorker({ type: 'update-proxy', proxyUrl });
    }

    /** 同步音纹采样时长；worker 会清理旧的前缀文件并重新检测当前歌曲 */
    public setFingerprintSeconds(seconds: unknown): void {
        this.fingerprintSeconds = normalizeFingerprintSeconds(seconds);
        this.postToWorker({
            type: 'set-fingerprint-seconds',
            seconds: this.fingerprintSeconds,
        });
    }

    /** 关闭模块，停止 worker */
    public dispose(): void {
        this.disposed = true;

        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }
        if (this.pruneTimer) {
            clearInterval(this.pruneTimer);
            this.pruneTimer = null;
        }

        for (const resolve of this.pendingCacheDeletes.values()) resolve(-1);
        this.pendingCacheDeletes.clear();

        if (this.worker) {
            // 优雅关闭：先发 shutdown 消息
            this.postToWorker({ type: 'shutdown' });

            // 等待 3 秒后强制 kill
            const killTimer = setTimeout(() => {
                try {
                    this.worker?.kill();
                } catch {
                    // ignore
                }
            }, 3000);

            this.worker.once('exit', () => {
                clearTimeout(killTimer);
            });

            this.worker = null;
        }

        this.port = null;
    }

    /** 播放缓存占用信息 */
    public async getCacheInfo(): Promise<IPlayCacheInfo> {
        if (!this.cacheDir) {
            return { path: '', sizeBytes: 0, entries: 0 };
        }
        const { sizeBytes, entries } = await this.measureDir(this.cacheDir);
        return { path: this.cacheDir, sizeBytes, entries };
    }

    /** 清空播放缓存；正在播放的歌曲会在后续 Range 请求时自然重建 */
    public async clearCache(): Promise<IPlayCacheInfo> {
        if (this.cacheDir) {
            this.postToWorker({ type: 'clear-cache' });
            try {
                await fsp.rm(this.cacheDir, { recursive: true, force: true });
                await fsp.mkdir(this.cacheDir, { recursive: true });
            } catch {
                // 删除失败时保持原目录，统计会如实反映
            }
        }
        return this.getCacheInfo();
    }

    /** 列出所有缓存条目（设置页缓存管理用） */
    public async getCacheEntries(): Promise<IPlayCacheEntryInfo[]> {
        if (!this.cacheDir) return [];

        const metas = await readCacheMetaFiles(this.cacheDir);
        const result: IPlayCacheEntryInfo[] = [];
        for (const { meta } of metas) {
            const parts = parsePlayCacheKey(meta.key);
            if (!parts) continue;

            let receivedBytes = 0;
            for (const index of new Set(meta.received)) {
                if (!Number.isInteger(index) || index < 0) continue;
                const start = index * meta.pieceSize;
                if (start >= meta.totalBytes) continue;
                receivedBytes += Math.min(meta.pieceSize, meta.totalBytes - start);
            }

            result.push({
                cacheKey: meta.key,
                platform: parts.platform,
                musicId: parts.id,
                quality: parts.quality,
                totalBytes: meta.totalBytes,
                receivedBytes,
                complete: !!meta.complete,
                createdAt: Number(meta.createdAt) || 0,
                lastAccess: Number(meta.lastAccess) || 0,
                contentType: meta.contentType || 'application/octet-stream',
            });
        }

        result.sort((a, b) => b.lastAccess - a.lastAccess);
        return result;
    }

    /** 删除指定缓存 key（可批量）；返回实际删除的条目数 */
    public async deleteCacheEntries(cacheKeys: string[]): Promise<number> {
        const keys = [
            ...new Set(
                (Array.isArray(cacheKeys) ? cacheKeys : []).filter(
                    (key) => typeof key === 'string' && key,
                ),
            ),
        ];
        if (!keys.length || !this.cacheDir) return 0;

        if (!this.worker) {
            return this.deleteCacheDirectories(keys);
        }

        const requestId = crypto.randomBytes(8).toString('hex');
        const deleted = await new Promise<number>((resolve) => {
            const timer = setTimeout(() => {
                this.pendingCacheDeletes.delete(requestId);
                resolve(-1);
            }, 5000);
            this.pendingCacheDeletes.set(requestId, (count) => {
                clearTimeout(timer);
                this.pendingCacheDeletes.delete(requestId);
                resolve(count);
            });
            this.postToWorker({ type: 'delete-cache', requestId, cacheKeys: keys });
        });

        if (deleted > 0) return deleted;
        // worker 未命中/未初始化时直接删目录兜底
        return this.deleteCacheDirectories(keys);
    }

    /** worker 不可用时直接按 meta 删除目录 */
    private async deleteCacheDirectories(cacheKeys: string[]): Promise<number> {
        if (!this.cacheDir) return 0;
        const keys = new Set(cacheKeys);
        const metas = await readCacheMetaFiles(this.cacheDir);
        let deleted = 0;
        for (const { dir, meta } of metas) {
            if (!keys.has(meta.key)) continue;
            try {
                await fsp.rm(dir, { recursive: true, force: true });
                deleted += 1;
            } catch {
                // 文件被占用时下次再删
            }
        }
        return deleted;
    }

    /** 处理 worker 的音源刷新请求 */
    private async handleRefreshSource(requestId: string, cacheKey: string): Promise<void> {
        const parts = parsePlayCacheKey(cacheKey);
        if (!parts || !this.sourceResolver) {
            this.postToWorker({
                type: 'refresh-source-result',
                requestId,
                error: !parts ? 'invalid-cache-key' : 'no-source-resolver',
            });
            return;
        }

        try {
            const source = await this.sourceResolver(parts.platform, parts.id, parts.quality);
            if (!source?.url) {
                this.postToWorker({
                    type: 'refresh-source-result',
                    requestId,
                    error: 'no-source',
                });
                return;
            }
            // 音质变化不能写回旧 key，否则会把不同码率的数据拼进同一份缓存
            if (parts.quality !== 'unknown' && source.quality && source.quality !== parts.quality) {
                this.postToWorker({
                    type: 'refresh-source-result',
                    requestId,
                    error: 'quality-mismatch',
                });
                return;
            }
            this.postToWorker({ type: 'refresh-source-result', requestId, source });
        } catch (e: any) {
            this.postToWorker({
                type: 'refresh-source-result',
                requestId,
                error: e?.message ?? 'refresh-failed',
            });
        }
    }

    /** 按最近访问时间清理超出上限的缓存条目 */
    private async pruneCache(): Promise<void> {
        if (this.disposed || !this.cacheDir) return;

        const maxGb = Number(appConfig.getConfigByKey('playCache.maxSizeGB') ?? 2);
        const maxBytes = Math.max(0, maxGb) * 1024 * 1024 * 1024;
        if (!maxBytes) return;

        const metas = await readCacheMetaFiles(this.cacheDir);
        if (!metas.length) return;

        const entries = await Promise.all(
            metas.map(async ({ dir, meta }) => ({
                dir,
                lastAccess: Number(meta.lastAccess) || 0,
                sizeBytes: await this.dirSize(dir),
            })),
        );

        let total = (await this.measureDir(this.cacheDir)).sizeBytes;
        if (total <= maxBytes) return;

        entries.sort((a, b) => a.lastAccess - b.lastAccess);
        const now = Date.now();
        for (const entry of entries) {
            if (total <= maxBytes) break;
            if (now - entry.lastAccess < PRUNE_ACTIVE_GUARD_MS) continue;
            try {
                await fsp.rm(entry.dir, { recursive: true, force: true });
                total -= entry.sizeBytes;
            } catch {
                // 正在被占用的条目下次再清理
            }
        }
    }

    private async measureDir(dir: string): Promise<{ sizeBytes: number; entries: number }> {
        let sizeBytes = 0;
        let entries = 0;
        const walk = async (current: string): Promise<void> => {
            let items: Dirent[];
            try {
                items = await fsp.readdir(current, { withFileTypes: true });
            } catch {
                return;
            }
            for (const item of items) {
                const fullPath = path.join(current, item.name);
                if (item.isDirectory()) {
                    await walk(fullPath);
                } else if (item.isFile()) {
                    try {
                        sizeBytes += (await fsp.stat(fullPath)).size;
                    } catch {
                        // 文件可能刚被清理
                    }
                    if (item.name === 'meta.json') entries += 1;
                }
            }
        };
        await walk(dir);
        return { sizeBytes, entries };
    }

    private async dirSize(dir: string): Promise<number> {
        let sizeBytes = 0;
        const walk = async (current: string): Promise<void> => {
            let items: Dirent[];
            try {
                items = await fsp.readdir(current, { withFileTypes: true });
            } catch {
                return;
            }
            for (const item of items) {
                const fullPath = path.join(current, item.name);
                if (item.isDirectory()) {
                    await walk(fullPath);
                } else if (item.isFile()) {
                    try {
                        sizeBytes += (await fsp.stat(fullPath)).size;
                    } catch {
                        // 文件可能刚被清理
                    }
                }
            }
        };
        await walk(dir);
        return sizeBytes;
    }

    /** fork 子进程运行代理服务器 */
    private spawnWorker(): void {
        if (this.disposed) return;

        try {
            this.worker = utilityProcess.fork(this.workerPath);
        } catch (err) {
            console.error('[RequestForwarder] Failed to fork worker:', err);
            this.scheduleRestart();
            return;
        }

        // 进程启动后下发令牌，worker 收到后才开始监听
        const worker = this.worker;
        worker.once('spawn', () => {
            if (this.worker === worker) {
                this.postToWorker({
                    type: 'init',
                    token: this.token,
                    cacheDir: this.cacheDir ?? undefined,
                    fingerprintSeconds: this.fingerprintSeconds,
                });
            }
        });

        // 接收 worker 消息
        this.worker.on('message', (message: IWorkerMessage) => {
            switch (message.type) {
                case 'ready': {
                    this.port = message.port;
                    this.restartCount = 0; // 成功启动，重置重试计数

                    console.log(`[RequestForwarder] Proxy server ready on port ${this.port}`);

                    // worker（重）启动后通知渲染进程：退出时已广播过 null，此处需恢复
                    this.broadcastInfoChanged();

                    // 重新发送代理配置（worker 重启后需要恢复）
                    if (this.lastProxyUrl !== null) {
                        this.updateWorkerProxy(this.lastProxyUrl);
                    }
                    // 重新同步音纹采样时长（init 已带，但 ready 前可能被改过）
                    this.setFingerprintSeconds(this.fingerprintSeconds);
                    break;
                }
                case 'error': {
                    console.error('[RequestForwarder] Worker reported error:', message.error);
                    break;
                }
                case 'refresh-source': {
                    void this.handleRefreshSource(message.requestId, message.cacheKey);
                    break;
                }
                case 'delete-cache-result': {
                    this.pendingCacheDeletes.get(message.requestId)?.(message.deleted);
                    break;
                }
                case 'fingerprint-ready': {
                    // 前 120 秒缓存已齐：交给渲染进程计算音纹并比对本地库
                    this.windowManager?.broadcast(IPC.FINGERPRINT_READY, message.payload);
                    break;
                }
                case 'cache-progress': {
                    // 进度条第二层：当前歌曲已缓存字节 / 总字节
                    this.windowManager?.broadcast(IPC.CACHE_PROGRESS, message.payload);
                    break;
                }
            }
        });

        // 监听 worker 退出
        this.worker.on('exit', (code) => {
            console.warn(`[RequestForwarder] Worker exited with code ${code}`);
            this.worker = null;
            this.port = null;

            for (const resolve of this.pendingCacheDeletes.values()) resolve(-1);
            this.pendingCacheDeletes.clear();

            if (!this.disposed) {
                // 通知渲染进程代理暂不可用，期间降级为直接请求
                this.broadcastInfoChanged();
                this.scheduleRestart();
            }
        });
    }

    /** 指数退避调度重启 */
    private scheduleRestart(): void {
        if (this.disposed) return;

        if (this.restartCount >= MAX_RESTART_COUNT) {
            console.error(
                `[RequestForwarder] Max restart attempts (${MAX_RESTART_COUNT}) reached, giving up`,
            );
            return;
        }

        const delay = BACKOFF_BASE_MS * Math.pow(2, this.restartCount);
        this.restartCount++;

        console.log(
            `[RequestForwarder] Scheduling restart in ${delay}ms (attempt ${this.restartCount}/${MAX_RESTART_COUNT})`,
        );

        this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            this.spawnWorker();
        }, delay);
    }

    /** 向当前 worker 发送消息，worker 不存在或已退出时静默忽略 */
    private postToWorker(message: IMainMessage): void {
        try {
            this.worker?.postMessage(message);
        } catch {
            // worker 可能未就绪或已经退出
        }
    }

    /** 广播连接信息变更到所有渲染进程 */
    private broadcastInfoChanged(): void {
        try {
            this.windowManager?.broadcast(IPC.INFO_CHANGED, this.getInfo());
        } catch {
            // windowManager 可能尚未就绪
        }
    }
}

const requestForwarder = new RequestForwarder();
export default requestForwarder;
