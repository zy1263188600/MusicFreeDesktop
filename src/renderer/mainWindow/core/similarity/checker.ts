/**
 * 播放相似检测 — 单曲检测流程
 *
 * 输入：worker 拼好的「前 120 秒」音频前缀文件。
 * 输出：与本地库歌曲的指纹相似度列表，按相似度倒序，结果保存在会话 atom 中。
 *
 * 设计约束：
 * - 不阻塞播放：由 worker 事件异步触发；
 * - 先按元数据时长预筛，避免为整个本地库计算指纹；
 * - 批量 preflight 命中指纹缓存，只有缺的才跑 fpcalc；
 * - 同一首歌（同 platform+id）同一时间只跑一个检测。
 */
import PQueue from 'p-queue';
import type { IPlayCacheFingerprintReady } from '@appTypes/infra/requestForwarder';
import audioFingerprint from '@infra/audioFingerprint/renderer';
import { detectVersionReason, normalizeTag } from '@infra/audioFingerprint/common/fingerprint';
import { buildFingerprintMatcher } from '@infra/audioFingerprint/common/hammingWasm';
import localMusic from '@infra/localMusic/renderer';
import musicSheet from '@infra/musicSheet/renderer';
import { currentMusicAtom, store as trackStore } from '@renderer/mainWindow/core/trackPlayer/store';
import { getSimilarityState, setSimilarityState, similarityKey } from './store';
import type { ISimilarityMatch } from './types';

/** 默认提示阈值：与去重弹窗「标准」一致 */
const MATCH_THRESHOLD = 0.88;
/** 低于该值不再计算完整相似度 */
const LOOSE_THRESHOLD = 0.8;
/** 被动检测的时长容差更宽：插件返回的时长可能和真实文件差十几秒 */
const DURATION_TOLERANCE_SECONDS = 30;
/** 单首最多保留的匹配数量 */
const MAX_MATCHES = 12;
/** 本地库补算指纹的并发 */
const COMPUTE_CONCURRENCY = 4;
/** 进度刷新节流，避免本地库大时高频写 atom */
const PROGRESS_THROTTLE_MS = 200;
/** 前缀/本地文件的起始位置可能有零点几秒偏移，允许最多约 5 秒的对齐搜索 */
const MAX_OFFSET_ITEMS = 40;
/** 偏移后至少保留 80% 的重叠长度，避免短重叠误判 */
const MIN_OVERLAP_RATIO = 0.8;

const inFlight = new Set<string>();
/** 多个检测任务共享指纹计算队列，避免同时打开太多 fpcalc */
const fingerprintQueue = new PQueue({ concurrency: COMPUTE_CONCURRENCY });

interface ILocalCandidate {
    platform: string;
    id: string;
    title: string;
    artist: string;
    album?: string;
    duration?: number;
    localPath: string;
    size?: number;
}

/** 同 hammingSimilarity，但允许 a/b 从头错开 offset 个指纹项 */
function similarityAtOffset(
    a: number[],
    b: number[],
    offset: number,
    minSimilarity: number,
): number {
    const aStart = offset > 0 ? 0 : -offset;
    const bStart = offset > 0 ? offset : 0;
    const n = Math.min(a.length - aStart, b.length - bStart);
    if (n <= 0) return 0;

    const total = n * 32;
    const allowed = Math.floor((1 - minSimilarity) * total);
    let mismatched = 0;
    for (let i = 0; i < n; i++) {
        let x = (a[aStart + i] ^ b[bStart + i]) >>> 0;
        x = x - ((x >>> 1) & 0x55555555);
        x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
        mismatched += (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
        if (mismatched > allowed) return (total - mismatched) / total;
    }
    return (total - mismatched) / total;
}

/**
 * 在线音源与本地文件可能存在零点几秒到几秒的起始偏移，
 * 直接同位置比较会从 0.96 掉到 0.5 左右。
 * 峰值宽度只有约 ±1 项，必须逐项搜索；随机候选有早退，实测 200 首约 20ms。
 */
function bestOffsetSimilarity(a: number[], b: number[], minSimilarity: number): number {
    const maxOffset = Math.min(
        MAX_OFFSET_ITEMS,
        Math.floor(Math.min(a.length, b.length) * (1 - MIN_OVERLAP_RATIO)),
    );
    if (maxOffset < 1) return similarityAtOffset(a, b, 0, minSimilarity);

    let best = 0;
    for (let offset = -maxOffset; offset <= maxOffset; offset++) {
        const value = similarityAtOffset(a, b, offset, minSimilarity);
        if (value > best) best = value;
    }
    return best;
}

function toCandidate(item: IMusic.IMusicItem): ILocalCandidate | null {
    const rec = item as unknown as Record<string, unknown>;
    if (typeof rec.localPath !== 'string' || !rec.localPath) return null;
    return {
        platform: item.platform,
        id: String(item.id),
        title: item.title,
        artist: item.artist,
        album: item.album,
        duration: item.duration,
        localPath: rec.localPath,
        size: typeof rec.fileSize === 'number' ? rec.fileSize : undefined,
    };
}

async function resolveTargetMusicItem(
    payload: IPlayCacheFingerprintReady,
): Promise<IMusic.IMusicItem | null> {
    const current = trackStore.get(currentMusicAtom);
    if (
        current &&
        current.platform === payload.platform &&
        String(current.id) === payload.musicId
    ) {
        return current as unknown as IMusic.IMusicItem;
    }
    try {
        return await musicSheet.getRawMusicItem(payload.platform, payload.musicId);
    } catch {
        return null;
    }
}

/**
 * 执行一次相似检测。同一首歌曲并发调用时只保留第一次。
 */
export async function runSimilarityCheck(payload: IPlayCacheFingerprintReady): Promise<void> {
    const key = similarityKey(payload.platform, payload.musicId);
    const prev = getSimilarityState({ platform: payload.platform, id: payload.musicId });
    // 同一首歌、同一样本时长已经算过（含不同音质的重复广播）直接复用结果；
    // 采样时长配置变化后即使状态是 done 也要重算。
    if (prev?.status === 'done' && prev.sampleSeconds === payload.sampleSeconds) return;
    if (inFlight.has(key)) return;

    inFlight.add(key);
    setSimilarityState(key, {
        status: 'checking',
        sampleSeconds: payload.sampleSeconds,
        cacheKey: payload.cacheKey,
        matches: [],
        done: 0,
        total: 0,
    });

    const startedAt = Date.now();
    let lastProgressAt = 0;
    const reportProgress = (done: number, total: number, force = false) => {
        const now = Date.now();
        if (!force && now - lastProgressAt < PROGRESS_THROTTLE_MS) return;
        lastProgressAt = now;
        const state = getSimilarityState({ platform: payload.platform, id: payload.musicId });
        if (!state || state.status !== 'checking') return;
        setSimilarityState(key, { ...state, done, total });
    };

    try {
        const target = await resolveTargetMusicItem(payload);
        const allSongs = await localMusic.getAllMusicItems();
        const allCandidates = allSongs
            .map(toCandidate)
            .filter((c): c is ILocalCandidate => c !== null);

        if (allCandidates.length === 0) {
            setSimilarityState(key, {
                status: 'done',
                verdict: 'clean',
                sampleSeconds: payload.sampleSeconds,
                cacheKey: payload.cacheKey,
                matches: [],
                done: 0,
                total: 0,
                checkedAt: Date.now(),
            });
            return;
        }

        const targetFp = await audioFingerprint.calculateFingerprint(payload.previewPath);
        if (targetFp.status !== 'success') {
            console.warn(
                '[Similarity] fpcalc failed for preview:',
                payload.previewPath,
                targetFp.message,
            );
            setSimilarityState(key, {
                status: 'error',
                sampleSeconds: payload.sampleSeconds,
                cacheKey: payload.cacheKey,
                matches: [],
                done: 0,
                total: 0,
                error: targetFp.message,
            });
            return;
        }

        // 整曲样本的 fpcalc 时长最准；120 秒前缀优先用播放器回写的真实时长
        const targetDuration =
            payload.isFull && targetFp.duration > 0
                ? targetFp.duration
                : payload.duration > 0
                  ? payload.duration
                  : Number(target?.duration) > 0
                    ? Number(target?.duration)
                    : 0;
        if (!targetDuration) {
            // 没有时长无法预筛，避免扫全库；部分样本等整曲补齐后再试
            setSimilarityState(key, {
                status: payload.isFull ? 'error' : 'waiting',
                sampleSeconds: payload.sampleSeconds,
                cacheKey: payload.cacheKey,
                matches: [],
                done: 0,
                total: 0,
                error: 'missing-duration',
            });
            return;
        }
        const targetTitle = target?.title ?? '';
        const targetArtist = target?.artist ?? '';
        const targetTag =
            targetTitle || targetArtist
                ? `${normalizeTag(targetTitle)}|${normalizeTag(targetArtist)}`
                : '';

        const candidates = allCandidates.filter((c) => {
            // 标题+歌手完全一致的候选始终参与比对，避免插件时长不准导致漏掉
            if (targetTag && `${normalizeTag(c.title)}|${normalizeTag(c.artist)}` === targetTag) {
                return true;
            }
            if (!c.duration) return true;
            return Math.abs(c.duration - targetDuration) <= DURATION_TOLERANCE_SECONDS;
        });

        if (candidates.length === 0) {
            setSimilarityState(key, {
                status: 'done',
                verdict: 'clean',
                sampleSeconds: payload.sampleSeconds,
                cacheKey: payload.cacheKey,
                matches: [],
                done: 0,
                total: 0,
                checkedAt: Date.now(),
            });
            return;
        }

        reportProgress(0, candidates.length, true);

        const fingerprints = new Map<string, number[]>();
        let done = 0;

        // 一次 preflight 拿回所有缓存命中的指纹；未命中的才逐首跑 fpcalc
        let preflight: Awaited<ReturnType<typeof audioFingerprint.preflight>> | null = null;
        try {
            preflight = await audioFingerprint.preflight(candidates.map((c) => c.localPath));
        } catch {
            preflight = null;
        }

        if (preflight) {
            for (const hit of preflight.hits) {
                fingerprints.set(hit.path, hit.fingerprint);
            }
            done = preflight.hits.length;
            reportProgress(done, candidates.length, true);

            const misses = new Set(preflight.misses);
            const errorPaths = new Set(preflight.errors.map((e) => e.path));
            await Promise.all(
                candidates
                    .filter((c) => misses.has(c.localPath))
                    .map((c) =>
                        fingerprintQueue.add(async () => {
                            try {
                                const result = await audioFingerprint.calculateFingerprint(
                                    c.localPath,
                                );
                                if (result.status === 'success') {
                                    fingerprints.set(c.localPath, result.fingerprint);
                                }
                            } catch {
                                // 单个文件失败不影响其他候选
                            } finally {
                                done += 1;
                                reportProgress(done, candidates.length);
                            }
                        }),
                    ),
            );
            done += errorPaths.size;
            reportProgress(done, candidates.length, true);
        } else {
            // preflight 通道不可用时降级为逐首计算
            await Promise.all(
                candidates.map((c) =>
                    fingerprintQueue.add(async () => {
                        try {
                            const result = await audioFingerprint.calculateFingerprint(c.localPath);
                            if (result.status === 'success') {
                                fingerprints.set(c.localPath, result.fingerprint);
                            }
                        } catch {
                            // 降级路径同样容忍单文件失败
                        } finally {
                            done += 1;
                            reportProgress(done, candidates.length);
                        }
                    }),
                ),
            );
        }

        const withFingerprint = candidates
            .map((candidate) => ({ candidate, fingerprint: fingerprints.get(candidate.localPath) }))
            .filter(
                (x): x is { candidate: ILocalCandidate; fingerprint: number[] } =>
                    Array.isArray(x.fingerprint) && x.fingerprint.length > 0,
            );

        // 目标指纹放 0 号位，其余候选一次平铺进 matcher，走 WASM/JS 兜底比对
        const matcher = withFingerprint.length
            ? await buildFingerprintMatcher([
                  targetFp.fingerprint,
                  ...withFingerprint.map((x) => x.fingerprint),
              ])
            : null;

        // 用户手动标记的「不同版本」组：签名是排序后的 key 用 | 连接
        const markedKeys = new Set<string>();
        try {
            const marks = await audioFingerprint.loadMarks();
            for (const signature of marks) {
                for (const part of signature.split('|')) {
                    if (part) markedKeys.add(part);
                }
            }
        } catch {
            // 标记文件读不到时只按自动版本识别判断
        }

        const matches: ISimilarityMatch[] = [];
        for (let i = 0; matcher && i < withFingerprint.length; i++) {
            const { candidate, fingerprint } = withFingerprint[i];
            // 先走 WASM 的同位置比较；偏移导致低分时再做起始位置对齐搜索
            let similarity = matcher.compare(0, i + 1, LOOSE_THRESHOLD);
            if (similarity < MATCH_THRESHOLD) {
                similarity = Math.max(
                    similarity,
                    bestOffsetSimilarity(targetFp.fingerprint, fingerprint, LOOSE_THRESHOLD),
                );
            }
            if (similarity < MATCH_THRESHOLD) continue;

            const isSameItem =
                candidate.platform === payload.platform && candidate.id === payload.musicId;
            const versionReason = isSameItem
                ? null
                : detectVersionReason(
                      {
                          title: targetTitle,
                          artist: targetArtist,
                          localPath: '',
                      },
                      {
                          title: candidate.title,
                          artist: candidate.artist,
                          localPath: candidate.localPath,
                      },
                  );
            const matchKey = `${candidate.platform}+${candidate.id}`;
            const isMarkedVersion = markedKeys.has(matchKey);

            matches.push({
                key: matchKey,
                platform: candidate.platform,
                id: candidate.id,
                title: candidate.title,
                artist: candidate.artist,
                album: candidate.album,
                duration: candidate.duration,
                localPath: candidate.localPath,
                size: candidate.size,
                similarity,
                versionReason,
                isMarkedVersion,
                isVersioned: isMarkedVersion || versionReason !== null,
                isSameItem,
            });
        }

        // 指纹已用完，释放原始数组
        for (const item of withFingerprint) item.fingerprint = [];
        fingerprints.clear();

        matches.sort((a, b) => b.similarity - a.similarity);
        const verdict =
            matches.length === 0
                ? 'clean'
                : matches.some((match) => !match.isVersioned)
                  ? 'duplicate'
                  : 'versioned';

        setSimilarityState(key, {
            status: 'done',
            verdict,
            sampleSeconds: payload.sampleSeconds,
            cacheKey: payload.cacheKey,
            matches: matches.slice(0, MAX_MATCHES),
            done: candidates.length,
            total: candidates.length,
            checkedAt: Date.now(),
        });
        console.info(
            `[Similarity] ${payload.platform}/${payload.musicId} checked in ${
                Date.now() - startedAt
            }ms, ${matches.length} match(es)`,
        );
    } catch (err: any) {
        console.error('[Similarity] check failed:', key, err);
        setSimilarityState(key, {
            status: 'error',
            sampleSeconds: payload.sampleSeconds,
            cacheKey: payload.cacheKey,
            matches: [],
            done: 0,
            total: 0,
            error: err?.message ?? 'similarity-check-failed',
        });
    } finally {
        inFlight.delete(key);
    }
}
