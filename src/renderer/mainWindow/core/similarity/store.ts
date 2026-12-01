/**
 * 播放相似检测 — 会话级状态
 *
 * 按 platform+id 保存检测结果，切歌不丢，用户点击下载时直接读取。
 * 随软件退出释放（播放缓存本身仍在磁盘，下次播放会重新检测）。
 */
import { atom, getDefaultStore } from 'jotai';
import { useAtomValue } from 'jotai/react';
import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';
import type { ISimilarityState } from './types';

export const similarityByKeyAtom = atom<Record<string, ISimilarityState>>({});

const store = getDefaultStore();

export function similarityKey(platform: string, id: string | number): string {
    return `${platform}+${id}`;
}

export function getSimilarityState(
    musicItem: { platform: string; id: string | number } | null | undefined,
): ISimilarityState | undefined {
    if (!musicItem) return undefined;
    return store.get(similarityByKeyAtom)[similarityKey(musicItem.platform, musicItem.id)];
}

export function setSimilarityState(key: string, state: ISimilarityState): void {
    const prev = store.get(similarityByKeyAtom);
    store.set(similarityByKeyAtom, { ...prev, [key]: state });
}

export function clearSimilarityStates(): void {
    store.set(similarityByKeyAtom, {});
}

/**
 * 用户新增/移除了「不同版本」标记后，就地重算已有结果的黄/红判定，
 * 不需要重新跑音纹。
 */
export function revalueSimilarityVerdicts(markedKeys: Set<string>): void {
    const prev = store.get(similarityByKeyAtom);
    let changed = false;
    const next: Record<string, ISimilarityState> = {};

    for (const [key, state] of Object.entries(prev)) {
        if (state.status !== 'done' || state.matches.length === 0) {
            next[key] = state;
            continue;
        }

        const matches = state.matches.map((match) => {
            const isMarkedVersion = markedKeys.has(match.key);
            const isVersioned = isMarkedVersion || match.versionReason !== null;
            if (isMarkedVersion !== match.isMarkedVersion || isVersioned !== match.isVersioned) {
                changed = true;
            }
            return { ...match, isMarkedVersion, isVersioned };
        });

        const verdict = matches.some((match) => !match.isVersioned) ? 'duplicate' : 'versioned';
        if (verdict !== state.verdict) changed = true;
        next[key] = { ...state, matches, verdict };
    }

    if (changed) store.set(similarityByKeyAtom, next);
}

/** 当前渲染进程内是否已有该歌曲的检测结果 */
export function useSimilarityState(
    musicItem: IMusic.IMusicItem | IMusicItemSlim | null | undefined,
): ISimilarityState | undefined {
    const map = useAtomValue(similarityByKeyAtom);
    if (!musicItem) return undefined;
    return map[similarityKey(musicItem.platform, musicItem.id)];
}
