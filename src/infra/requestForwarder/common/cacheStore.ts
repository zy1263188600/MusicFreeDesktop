/**
 * requestForwarder — 播放缓存存储
 *
 * 按块保存播放代理收到的原始音频字节：
 *
 *   <root>/<sha1(key)>/
 *     meta.json
 *     pieces/000000.piece
 *
 * 设计约束（对应历史上下载器踩过的坑）：
 * - 先写块文件并确认长度，再更新 meta 的 received；崩溃最多丢标记，重下该块
 * - 读取时校验块文件长度，长度不符视为坏块并回源重下
 * - 同一 key 只由一个 worker 进程写入，meta 写入串行化
 * - 完整性只认「所有块长度正确且 received 齐全」，不认文件是否存在
 */
import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import type { FileHandle } from 'fs/promises';
import path from 'path';

export const PLAY_CACHE_VERSION = 1;
export const PLAY_CACHE_PIECE_SIZE = 512 * 1024;

const META_FILE = 'meta.json';
const PIECES_DIR = 'pieces';
const PIECE_EXT = '.piece';

export interface IPlayCacheMeta {
    version: number;
    key: string;
    /** 上游音频总字节数；未知时为 0（不缓存） */
    totalBytes: number;
    contentType: string;
    etag?: string;
    lastModified?: string;
    pieceSize: number;
    /** 歌曲元数据时长（秒）；旧版本缓存条目可能没有 */
    duration?: number;
    /** 已完整落盘的块索引 */
    received: number[];
    complete: boolean;
    createdAt: number;
    lastAccess: number;
}

export interface IPlayCacheEntry {
    key: string;
    dir: string;
    meta: IPlayCacheMeta;
    received: Set<number>;
    /** 上次把 lastAccess 持久化到磁盘的时间 */
    accessPersistedAt: number;
}

export interface ICreateCacheEntryOptions {
    totalBytes: number;
    contentType: string;
    etag?: string;
    lastModified?: string;
    /** 歌曲元数据时长（秒） */
    duration?: number;
}

function hashKey(key: string): string {
    return crypto.createHash('sha1').update(key).digest('hex');
}

export class PlayCacheStore {
    private readonly entries = new Map<string, IPlayCacheEntry>();
    private metaWriteChain: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly rootDir: string,
        private readonly pieceSize = PLAY_CACHE_PIECE_SIZE,
    ) {}

    /** 确保根目录存在 */
    async init(): Promise<void> {
        await fsp.mkdir(this.rootDir, { recursive: true });
    }

    getRootDir(): string {
        return this.rootDir;
    }

    getPieceSize(): number {
        return this.pieceSize;
    }

    /** 读取缓存条目；meta 不存在或损坏时返回 null */
    async get(key: string): Promise<IPlayCacheEntry | null> {
        const existing = this.entries.get(key);
        if (existing) return existing;

        const dir = this.dirForKey(key);
        const metaPath = path.join(dir, META_FILE);
        try {
            const raw = await fsp.readFile(metaPath, 'utf-8');
            const meta = JSON.parse(raw) as IPlayCacheMeta;
            if (
                meta?.version !== PLAY_CACHE_VERSION ||
                meta.key !== key ||
                !Number.isFinite(meta.totalBytes) ||
                meta.totalBytes <= 0 ||
                meta.pieceSize !== this.pieceSize ||
                !Array.isArray(meta.received)
            ) {
                await this.removeDir(dir);
                return null;
            }

            const received = new Set<number>();
            for (const index of meta.received) {
                if (Number.isInteger(index) && index >= 0 && index < this.getPieceCount(meta)) {
                    received.add(index);
                }
            }
            meta.received = [...received];
            meta.complete = received.size === this.getPieceCount(meta);

            const entry: IPlayCacheEntry = {
                key,
                dir,
                meta,
                received,
                accessPersistedAt: Date.now(),
            };
            this.entries.set(key, entry);
            return entry;
        } catch (e: any) {
            if (e?.code !== 'ENOENT') {
                await this.removeDir(dir);
            }
            return null;
        }
    }

    /** 创建新的缓存条目（已存在则复用） */
    async create(key: string, options: ICreateCacheEntryOptions): Promise<IPlayCacheEntry> {
        const existing = await this.get(key);
        if (existing) return existing;

        const dir = this.dirForKey(key);
        await fsp.mkdir(path.join(dir, PIECES_DIR), { recursive: true });

        const now = Date.now();
        const meta: IPlayCacheMeta = {
            version: PLAY_CACHE_VERSION,
            key,
            totalBytes: options.totalBytes,
            contentType: options.contentType || 'application/octet-stream',
            etag: options.etag,
            lastModified: options.lastModified,
            pieceSize: this.pieceSize,
            duration: options.duration && options.duration > 0 ? options.duration : undefined,
            received: [],
            complete: false,
            createdAt: now,
            lastAccess: now,
        };
        const entry: IPlayCacheEntry = {
            key,
            dir,
            meta,
            received: new Set(),
            accessPersistedAt: now,
        };
        this.entries.set(key, entry);
        try {
            await this.saveMeta(entry);
        } catch {
            // meta 落盘失败不影响本次播放；重启后该条目会按缺失重建
        }
        return entry;
    }

    /** 删除单个缓存条目 */
    async delete(key: string): Promise<void> {
        this.entries.delete(key);
        await this.removeDir(this.dirForKey(key));
    }

    /** 清空整个缓存目录 */
    async clear(): Promise<void> {
        this.entries.clear();
        await fsp.rm(this.rootDir, { recursive: true, force: true });
        await fsp.mkdir(this.rootDir, { recursive: true });
    }

    /** 更新最近访问时间；最多每 30 秒落盘一次 */
    markAccess(entry: IPlayCacheEntry): void {
        entry.meta.lastAccess = Date.now();
        if (entry.meta.lastAccess - entry.accessPersistedAt < 30_000) return;
        entry.accessPersistedAt = entry.meta.lastAccess;
        void this.saveMeta(entry).catch(() => {
            // 访问时间只用于 LRU，写失败下次再写
        });
    }

    /** 补写歌曲时长（旧条目 / 首次请求未带 duration） */
    async setDuration(entry: IPlayCacheEntry, duration: number | undefined): Promise<void> {
        if (!duration || !Number.isFinite(duration) || duration <= 0) return;
        if (entry.meta.duration === duration) return;
        entry.meta.duration = duration;
        try {
            await this.saveMeta(entry);
        } catch {
            // 只影响后续音纹检测，写失败不阻塞播放
        }
    }

    /**
     * 计算「前 N 秒音频」需要的块范围。
     * - 有时长：按字节比例 + 6% VBR 余量 + 1 个整块，保证覆盖完整 N 秒
     * - 无时长：只有整曲缓存完整时才可用
     * - m4a/mp4 的 moov 可能在文件尾，前缀文件无法解码，只接受整曲
     */
    getPrefixCoverage(
        entry: IPlayCacheEntry,
        seconds = 120,
    ): { endIndex: number; prefixBytes: number } | null {
        const { totalBytes, pieceSize, duration } = entry.meta;
        if (!totalBytes || totalBytes <= 0 || !pieceSize) return null;

        const isMp4Container = /(mp4|m4a)/i.test(entry.meta.contentType ?? '');
        if (isMp4Container && !entry.meta.complete) return null;

        let prefixBytes: number;
        if (isMp4Container || !duration || !Number.isFinite(duration) || duration <= 0) {
            // mp4/m4a 必须整曲（moov 可能在尾部）；没有时长时也只能等整曲
            if (!entry.meta.complete) return null;
            prefixBytes = totalBytes;
        } else {
            const coveredSeconds = Math.min(seconds, duration);
            const estimated = (totalBytes * coveredSeconds) / duration;
            prefixBytes = Math.min(totalBytes, Math.ceil(estimated * 1.06) + pieceSize);
        }

        const endIndex = Math.min(
            this.getPieceCount(entry) - 1,
            Math.max(0, Math.ceil(prefixBytes / pieceSize) - 1),
        );
        return {
            endIndex,
            prefixBytes: Math.min(totalBytes, (endIndex + 1) * pieceSize),
        };
    }

    /**
     * 把 0..endIndex 的块按顺序拼成文件，供 fpcalc 读取。
     * 任一块缺失/损坏都返回 false，调用方等后续写块后重试。
     */
    async writePrefixFile(
        entry: IPlayCacheEntry,
        endIndex: number,
        outputPath: string,
    ): Promise<boolean> {
        const tempPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
        let handle: FileHandle | null = null;
        try {
            await fsp.mkdir(path.dirname(outputPath), { recursive: true });
            handle = await fsp.open(tempPath, 'w');
            for (let index = 0; index <= endIndex; index++) {
                const data = await this.readPiece(entry, index);
                if (!data) {
                    await handle.close();
                    handle = null;
                    await fsp.rm(tempPath, { force: true });
                    return false;
                }
                let written = 0;
                while (written < data.length) {
                    const result = await handle.write(data, written, data.length - written);
                    if (!result.bytesWritten) throw new Error('play-cache: prefix write failed');
                    written += result.bytesWritten;
                }
            }
            await handle.close();
            handle = null;
            await fsp.rm(outputPath, { force: true });
            await fsp.rename(tempPath, outputPath);
            return true;
        } catch {
            if (handle) await handle.close().catch(() => {});
            await fsp.rm(tempPath, { force: true }).catch(() => {});
            return false;
        }
    }

    /** 块总数 */
    getPieceCount(entry: IPlayCacheEntry | IPlayCacheMeta): number {
        const meta = 'meta' in entry ? entry.meta : entry;
        if (meta.totalBytes <= 0) return 0;
        return Math.ceil(meta.totalBytes / meta.pieceSize);
    }

    /** 块在文件中的起始字节 */
    getPieceStart(entry: IPlayCacheEntry, index: number): number {
        return index * entry.meta.pieceSize;
    }

    /** 块在文件中的结束字节（含） */
    getPieceEnd(entry: IPlayCacheEntry, index: number): number {
        return Math.min((index + 1) * entry.meta.pieceSize, entry.meta.totalBytes) - 1;
    }

    /** 块应有的字节数 */
    getPieceLength(entry: IPlayCacheEntry, index: number): number {
        const start = this.getPieceStart(entry, index);
        return Math.min(entry.meta.pieceSize, entry.meta.totalBytes - start);
    }

    hasPiece(entry: IPlayCacheEntry, index: number): boolean {
        return entry.received.has(index);
    }

    /** 已落盘字节数（按块实际长度累加，最后一块可能不满） */
    getReceivedBytes(entry: IPlayCacheEntry): number {
        let bytes = 0;
        for (const index of entry.received) {
            if (index < 0 || index >= this.getPieceCount(entry)) continue;
            bytes += this.getPieceLength(entry, index);
        }
        return bytes;
    }

    /** 区间 [start, end]（字节，含）覆盖的块索引范围 */
    getPieceIndexRange(
        entry: IPlayCacheEntry,
        start: number,
        end: number,
    ): { from: number; to: number } {
        return {
            from: Math.floor(start / entry.meta.pieceSize),
            to: Math.floor(end / entry.meta.pieceSize),
        };
    }

    /** 读取块；文件缺失或长度不符时移除标记并返回 null */
    async readPiece(entry: IPlayCacheEntry, index: number): Promise<Buffer | null> {
        const piecePath = this.piecePath(entry, index);
        const expected = this.getPieceLength(entry, index);
        try {
            const data = await fsp.readFile(piecePath);
            if (expected <= 0 || data.length !== expected) {
                await this.dropPiece(entry, index);
                return null;
            }
            return data;
        } catch (e: any) {
            if (e?.code === 'ENOENT') {
                await this.dropPiece(entry, index);
                return null;
            }
            throw e;
        }
    }

    /**
     * 写入整块。长度不符直接拒绝，避免把坏块标记为完整。
     * 先写临时文件再 rename，避免读到半块。
     */
    async writePiece(entry: IPlayCacheEntry, index: number, data: Buffer): Promise<void> {
        const expected = this.getPieceLength(entry, index);
        if (expected <= 0 || data.length !== expected) {
            throw new Error(
                `play-cache: invalid piece length ${data.length}, expected ${expected}`,
            );
        }

        const piecePath = this.piecePath(entry, index);
        const tempPath = `${piecePath}.${process.pid}.${Date.now()}.tmp`;
        await fsp.mkdir(path.dirname(piecePath), { recursive: true });
        await fsp.writeFile(tempPath, data);
        try {
            await fsp.rm(piecePath, { force: true });
            await fsp.rename(tempPath, piecePath);
        } catch (e) {
            await fsp.rm(tempPath, { force: true }).catch(() => {});
            throw e;
        }

        entry.received.add(index);
        entry.meta.received = [...entry.received];
        entry.meta.complete = entry.received.size === this.getPieceCount(entry);
        entry.meta.lastAccess = Date.now();
        try {
            await this.saveMeta(entry);
        } catch {
            // meta 落盘失败不影响本次播放；重启后最多重下该块
        }
    }

    /** 删除损坏/缺失块并更新 meta */
    private async dropPiece(entry: IPlayCacheEntry, index: number): Promise<void> {
        if (!entry.received.has(index)) return;
        entry.received.delete(index);
        entry.meta.received = [...entry.received];
        entry.meta.complete = false;
        await fsp.rm(this.piecePath(entry, index), { force: true }).catch(() => {});
        try {
            await this.saveMeta(entry);
        } catch {
            // 读取路径不因 meta 写失败而中断
        }
    }

    private piecePath(entry: IPlayCacheEntry, index: number): string {
        return path.join(entry.dir, PIECES_DIR, `${String(index).padStart(6, '0')}${PIECE_EXT}`);
    }

    private dirForKey(key: string): string {
        return path.join(this.rootDir, hashKey(key));
    }

    private async removeDir(dir: string): Promise<void> {
        try {
            await fsp.rm(dir, { recursive: true, force: true });
        } catch {
            // 删除失败不阻塞主流程
        }
    }

    /** meta 写入串行化 + 原子替换，避免 JSON 撕裂 */
    private async saveMeta(entry: IPlayCacheEntry): Promise<void> {
        const snapshot = JSON.stringify(entry.meta);
        const metaPath = path.join(entry.dir, META_FILE);
        const tempPath = `${metaPath}.${process.pid}.${Date.now()}.tmp`;

        const run = this.metaWriteChain.then(async () => {
            await fsp.mkdir(entry.dir, { recursive: true });
            await fsp.writeFile(tempPath, snapshot, 'utf-8');
            await fsp.rm(metaPath, { force: true });
            await fsp.rename(tempPath, metaPath);
        });
        this.metaWriteChain = run.catch((): undefined => undefined);
        await run;
    }
}

/** 读取目录下所有 meta.json（供主进程统计/清理使用） */
export async function readCacheMetaFiles(
    rootDir: string,
): Promise<Array<{ dir: string; meta: IPlayCacheMeta }>> {
    const result: Array<{ dir: string; meta: IPlayCacheMeta }> = [];
    let dirs: fs.Dirent[];
    try {
        dirs = await fsp.readdir(rootDir, { withFileTypes: true });
    } catch {
        return result;
    }
    for (const dir of dirs) {
        if (!dir.isDirectory()) continue;
        const fullDir = path.join(rootDir, dir.name);
        try {
            const raw = await fsp.readFile(path.join(fullDir, META_FILE), 'utf-8');
            const meta = JSON.parse(raw) as IPlayCacheMeta;
            if (
                meta?.version === PLAY_CACHE_VERSION &&
                typeof meta.key === 'string' &&
                Number.isFinite(meta.totalBytes) &&
                meta.totalBytes > 0 &&
                Number.isFinite(meta.pieceSize) &&
                meta.pieceSize > 0 &&
                Array.isArray(meta.received)
            ) {
                result.push({ dir: fullDir, meta });
            }
        } catch {
            // 没有 meta 的目录由清理逻辑按目录大小处理
        }
    }
    return result;
}
