/**
 * DuplicateMusicModal — 扫描编排（模式调度 + 并发 + 取消）
 *
 * 四种模式：
 *  - audio    音纹相似：fpcalc 指纹 + Hamming 相似度 + 时长容差
 *  - exact    完全相同：文件 MD5
 *  - tag      相同标签：归一化标题 + 歌手 + 专辑 + 时长分桶
 *  - filename 相同文件名：去扩展名归一化
 */
import PQueue from 'p-queue';
import { buildTagKey, fileBaseKey, groupByKey } from '@infra/audioFingerprint/common/fingerprint';
import {
    buildFingerprintMatcher,
    type IFingerprintMatcher,
} from '@infra/audioFingerprint/common/hammingWasm';
import audioFingerprint from '@infra/audioFingerprint/renderer';

export type ScanMode = 'audio' | 'exact' | 'tag' | 'filename';
export type SimilarityLevel = 'strict' | 'standard' | 'loose';

/** 相似度阈值：严格 0.95 / 标准 0.88 / 宽松 0.80 */
export const THRESHOLDS: Record<SimilarityLevel, number> = {
    strict: 0.95,
    standard: 0.88,
    loose: 0.8,
};

export interface ScanItem {
    key: string;
    title: string;
    artist: string;
    album?: string;
    duration?: number;
    localPath: string;
    size?: number;
}

export interface DuplicateGroup {
    ids: string[];
    items: ScanItem[];
}

export interface ScanStats {
    hit: number;
    computed: number;
    skipped: number;
}

const emptyStats = (): ScanStats => ({ hit: 0, computed: 0, skipped: 0 });

/** 音纹对比阶段的渐进回调：计算阶段不产出组，进入对比后逐组上报 */
export interface AudioScanHooks {
    /** 指纹计算完毕、开始两两对比时触发，参数为参与对比的条目数 */
    onCompareStart?: (total: number) => void;
    /** 对比进度：已处理的种子数 / 参与对比的条目数 */
    onCompareProgress?: (done: number, total: number) => void;
    /** 每发现一组立即回调，组顺序与最终结果一致（值为 items 下标） */
    onGroup?: (indices: number[]) => void;
}

/** 本地库条目转扫描条目：没有本地路径的（在线歌曲）直接丢弃 */
export function toScanItems(items: IMusic.IMusicItem[]): ScanItem[] {
    const out: ScanItem[] = [];
    for (const item of items) {
        const rec = item as unknown as Record<string, unknown>;
        if (typeof rec.localPath !== 'string') continue;
        const fileSize = rec.fileSize;
        out.push({
            key: `${item.platform}+${item.id}`,
            title: item.title,
            artist: item.artist,
            album: item.album,
            duration: item.duration,
            localPath: rec.localPath,
            size: typeof fileSize === 'number' ? fileSize : undefined,
        });
    }
    return out;
}

export async function runDuplicateScan(
    items: ScanItem[],
    mode: ScanMode,
    threshold: number,
    onProgress: (done: number, total: number) => void,
    shouldCancel: () => boolean,
    hooks?: AudioScanHooks,
): Promise<{
    groups: DuplicateGroup[];
    skipped: Array<{ path: string; message: string }>;
    stats: ScanStats;
}> {
    const skipped: Array<{ path: string; message: string }> = [];
    if (mode === 'tag') {
        const keys = items.map((it) =>
            buildTagKey(it.title, it.artist, it.album ?? '', it.duration),
        );
        return { groups: toGroups(items, groupByKey(keys)), skipped, stats: emptyStats() };
    }
    if (mode === 'filename') {
        const keys = items.map((it) => fileBaseKey(it.localPath));
        return { groups: toGroups(items, groupByKey(keys)), skipped, stats: emptyStats() };
    }
    if (mode === 'exact') {
        const queue = new PQueue({ concurrency: 4 });
        const hashes = new Array<string>(items.length).fill('');
        let done = 0;
        await Promise.all(
            items.map((it, i) =>
                queue.add(async () => {
                    if (shouldCancel()) return;
                    const r = await audioFingerprint.getFileHash(it.localPath);
                    if (r.status === 'success') hashes[i] = r.hash;
                    else skipped.push({ path: it.localPath, message: r.message });
                    done += 1;
                    onProgress(done, items.length);
                }),
            ),
        );
        if (shouldCancel()) return { groups: [], skipped, stats: emptyStats() };
        const keyed = hashes.map((h, i) => (h ? `hash:${h}` : `uniq:${i}`));
        return { groups: toGroups(items, groupByKey(keyed)), skipped, stats: emptyStats() };
    }

    // audio：指纹相似
    const stats = emptyStats();
    const decoded: Array<number[] | null> = new Array(items.length).fill(null);
    const durations = items.map((it) => it.duration ?? 0);
    let done = 0;

    const applySuccess = (i: number, fingerprint: number[], duration: number, cached: boolean) => {
        if (cached) stats.hit += 1;
        else stats.computed += 1;
        // 主进程缓存和 fpcalc 输出都已是干净的 number[]，无需再 decode
        decoded[i] = fingerprint;
        if (!items[i].duration) durations[i] = duration;
        // 库里没时长就用 fpcalc 回填，供结果行展示
        if (items[i].duration === undefined) items[i] = { ...items[i], duration };
    };

    // 1) 批量预检：一次 IPC 拿回全部缓存命中项，命中项完全跳过 fpcalc 与后续 IPC。
    //    主进程不支持该通道（老版本 / IPC 异常）时降级为逐文件计算。
    const pending: number[] = [];
    let preflight: Awaited<ReturnType<typeof audioFingerprint.preflight>> | null = null;
    try {
        preflight = await audioFingerprint.preflight(items.map((it) => it.localPath));
    } catch {
        preflight = null;
    }

    if (preflight) {
        const hitByPath = new Map(preflight.hits.map((h) => [h.path, h]));
        const errorByPath = new Map(preflight.errors.map((e) => [e.path, e.message]));
        for (let i = 0; i < items.length; i++) {
            const it = items[i];
            const hit = hitByPath.get(it.localPath);
            if (hit) {
                applySuccess(i, hit.fingerprint, hit.duration, true);
                done += 1;
                continue;
            }
            const error = errorByPath.get(it.localPath);
            if (error) {
                stats.skipped += 1;
                skipped.push({ path: it.localPath, message: error });
                done += 1;
                continue;
            }
            pending.push(i);
        }
        // 命中项一次性推进进度，避免上千次同步状态更新
        if (done) onProgress(done, items.length);
    } else {
        for (let i = 0; i < items.length; i++) pending.push(i);
    }

    if (shouldCancel()) return { groups: [], skipped, stats };

    // 2) 只对未命中的文件跑 fpcalc
    const queue = new PQueue({ concurrency: 8 });
    await Promise.all(
        pending.map((i) =>
            queue.add(async () => {
                if (shouldCancel()) return;
                const it = items[i];
                const r = await audioFingerprint.calculateFingerprint(it.localPath);
                if (r.status === 'success') {
                    applySuccess(i, r.fingerprint, r.duration, r.cached);
                } else {
                    stats.skipped += 1;
                    skipped.push({ path: it.localPath, message: r.message });
                }
                done += 1;
                onProgress(done, items.length);
            }),
        ),
    );
    if (shouldCancel()) return { groups: [], skipped, stats };
    const valid = items
        .map((it, i) => ({ index: i, fingerprint: decoded[i], duration: durations[i] }))
        .filter((x) => x.fingerprint !== null) as Array<{
        index: number;
        fingerprint: number[];
        duration: number;
    }>;
    hooks?.onCompareStart?.(valid.length);
    const matcher = await buildFingerprintMatcher(valid.map((v) => v.fingerprint));
    // 指纹已平铺进 matcher 的连续内存，释放原始数组（大库可省十几 MB）
    for (const v of valid) v.fingerprint = [];
    if (shouldCancel()) return { groups: [], skipped, stats };
    const idxGroups = await groupBySimilarityIncremental(valid, threshold, matcher, {
        shouldCancel,
        onProgress: hooks?.onCompareProgress,
        onGroup: hooks?.onGroup,
    });
    return {
        groups: idxGroups.map((idxs) => ({
            ids: idxs.map((k) => items[k].key),
            items: idxs.map((k) => items[k]),
        })),
        skipped,
        stats,
    };
}

/**
 * 与公共 groupBySimilarity 相同的贪心分组，但分批让出主线程：
 * 每发现一组立即回调，便于 UI 边对比边展示；期间可取消。
 * 组一旦形成即为最终结果，不会在后续比较中被合并，因此可安全增量展示。
 */
async function groupBySimilarityIncremental(
    items: Array<{ index: number; fingerprint: number[]; duration: number }>,
    threshold: number,
    matcher: IFingerprintMatcher,
    options: {
        shouldCancel: () => boolean;
        onProgress?: (done: number, total: number) => void;
        onGroup?: (indices: number[]) => void;
    },
): Promise<number[][]> {
    const groups: number[][] = [];
    const used = new Set<number>();
    const total = items.length;
    const reportEvery = Math.max(1, Math.floor(total / 100));
    let lastYield = Date.now();

    for (let i = 0; i < total; i++) {
        if (options.shouldCancel()) break;
        if (!used.has(items[i].index)) {
            const group = [items[i].index];
            used.add(items[i].index);
            for (let j = i + 1; j < total; j++) {
                if (used.has(items[j].index)) continue;
                if (Math.abs(items[i].duration - items[j].duration) > 15) continue;
                const similarity = matcher.compare(i, j, threshold);
                if (similarity >= threshold) {
                    group.push(items[j].index);
                    used.add(items[j].index);
                }
            }
            if (group.length > 1) {
                groups.push(group);
                options.onGroup?.(group);
            }
        }
        if ((i + 1) % reportEvery === 0 || i === total - 1) {
            options.onProgress?.(i + 1, total);
        }
        // 约每 16ms 让出一次主线程，让进度条和已发现的组即时渲染
        if (Date.now() - lastYield >= 16) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            lastYield = Date.now();
        }
    }
    return groups;
}

function toGroups(items: ScanItem[], m: Map<string, number[]>): DuplicateGroup[] {
    const out: DuplicateGroup[] = [];
    m.forEach((idxs) => {
        if (idxs.length > 1) {
            out.push({ ids: idxs.map((k) => items[k].key), items: idxs.map((k) => items[k]) });
        }
    });
    return out;
}
