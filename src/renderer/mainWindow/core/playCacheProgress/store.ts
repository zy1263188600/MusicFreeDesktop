/**
 * 播放缓存进度 — 会话级状态
 *
 * worker 每次写入缓存块后上报「已落盘字节 / 音频总字节」，
 * 播放进度条用它渲染第二层缓存进度。
 */
import { atom, getDefaultStore } from 'jotai';
import { useAtomValue } from 'jotai/react';
import type { IPlayCacheProgress } from '@appTypes/infra/requestForwarder';
import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';

export interface IPlayCacheProgressState {
    cacheKey: string;
    totalBytes: number;
    receivedBytes: number;
    complete: boolean;
    updatedAt: number;
}

/** key = platform+id（同一首歌不同音质共用一条展示，最新上报为准） */
export const playCacheProgressAtom = atom<Record<string, IPlayCacheProgressState>>({});

const store = getDefaultStore();

function keyOf(platform: string, id: string | number): string {
    return `${platform}+${id}`;
}

export function setPlayCacheProgress(progress: IPlayCacheProgress): void {
    const key = keyOf(progress.platform, progress.musicId);
    const prev = store.get(playCacheProgressAtom);
    const old = prev[key];
    if (
        old &&
        old.cacheKey === progress.cacheKey &&
        old.totalBytes === progress.totalBytes &&
        old.receivedBytes === progress.receivedBytes &&
        old.complete === progress.complete
    ) {
        return;
    }

    store.set(playCacheProgressAtom, {
        ...prev,
        [key]: {
            cacheKey: progress.cacheKey,
            totalBytes: progress.totalBytes,
            receivedBytes: progress.receivedBytes,
            complete: progress.complete,
            updatedAt: Date.now(),
        },
    });
}

export function clearPlayCacheProgress(): void {
    store.set(playCacheProgressAtom, {});
}

/** 删除单首缓存后只清掉这首歌的进度，不影响当前正在播放的歌曲 */
export function clearPlayCacheProgressFor(platform: string, id: string | number): void {
    const key = keyOf(platform, id);
    const prev = store.get(playCacheProgressAtom);
    if (!(key in prev)) return;
    const next = { ...prev };
    delete next[key];
    store.set(playCacheProgressAtom, next);
}

export function usePlayCacheProgress(
    musicItem: IMusic.IMusicItem | IMusicItemSlim | null | undefined,
): IPlayCacheProgressState | undefined {
    const map = useAtomValue(playCacheProgressAtom);
    if (!musicItem) return undefined;
    return map[keyOf(musicItem.platform, musicItem.id)];
}

/** 当前歌曲缓存百分比 0–100 */
export function usePlayCachePercent(
    musicItem: IMusic.IMusicItem | IMusicItemSlim | null | undefined,
): number {
    const progress = usePlayCacheProgress(musicItem);
    if (!progress || progress.totalBytes <= 0) return 0;
    return Math.max(0, Math.min(100, (progress.receivedBytes / progress.totalBytes) * 100));
}
