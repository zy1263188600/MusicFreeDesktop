/**
 * 播放相似检测 — 初始化
 *
 * 订阅播放缓存 worker 的「前 120 秒已缓存」事件：
 * 播放走到 120 秒附近（或下载已覆盖前 120 秒）时自动计算音纹，
 * 与本地库比对，结果保留在会话 atom 中，供播放条徽标与下载提示使用。
 */
import requestForwarder from '@infra/requestForwarder/renderer';
import audioFingerprint from '@infra/audioFingerprint/renderer';
import appConfig from '@infra/appConfig/renderer';
import { normalizeFingerprintSeconds } from '@infra/audioFingerprint/common/constant';
import {
    clearSimilarityStates,
    getSimilarityState,
    revalueSimilarityVerdicts,
    setSimilarityState,
    similarityKey,
} from './store';
import { runSimilarityCheck } from './checker';

/**
 * 播放开始（音源已交给代理）：先展示中性的「等待缓存」状态，
 * 并通知 worker 清除该 key 的已通知标记，让失败过的检测可以重试。
 */
export function notePlaybackStarted(
    musicItem: { platform: string; id: string | number },
    cacheKey: string,
): void {
    const key = similarityKey(musicItem.platform, musicItem.id);
    const prev = getSimilarityState(musicItem);
    const sampleSeconds = normalizeFingerprintSeconds(
        appConfig.getConfigByKey('localMusic.fingerprintSeconds'),
    );

    // 无论是否已有结果，都让 worker 重新上报一次缓存进度；
    // 已有同采样时长的结果/正在比对时保持状态不变，否则回到等待缓存并重算。
    requestForwarder.notifyPlaybackStarted(cacheKey);
    if (
        prev &&
        (prev.status === 'done' || prev.status === 'checking') &&
        prev.sampleSeconds === sampleSeconds
    ) {
        return;
    }

    setSimilarityState(key, {
        status: 'waiting',
        sampleSeconds,
        cacheKey,
        matches: [],
        done: 0,
        total: 0,
    });
}

class SimilarityService {
    private unsubscribe: (() => void) | null = null;
    private isSetup = false;

    setup(): void {
        if (this.isSetup) return;
        this.isSetup = true;
        this.unsubscribe = requestForwarder.onFingerprintReady((payload) => {
            void runSimilarityCheck(payload);
        });
    }

    /** 播放缓存被清空/删除后，已算结果可能失去依据，清空会话结果 */
    reset(): void {
        clearSimilarityStates();
    }

    /** 版本标记变更后，就地重算已有结果的黄/红判定 */
    async refreshMarkedVersions(): Promise<void> {
        try {
            const marks = await audioFingerprint.loadMarks();
            const markedKeys = new Set<string>();
            for (const signature of marks) {
                for (const part of signature.split('|')) {
                    if (part) markedKeys.add(part);
                }
            }
            revalueSimilarityVerdicts(markedKeys);
        } catch {
            // 标记文件读取失败时保留原判定
        }
    }

    dispose(): void {
        this.unsubscribe?.();
        this.unsubscribe = null;
        this.isSetup = false;
    }
}

const similarity = new SimilarityService();
export default similarity;
