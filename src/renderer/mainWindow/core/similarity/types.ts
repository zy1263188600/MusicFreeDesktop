import type { VersionReason } from '@infra/audioFingerprint/common/fingerprint';

/** 本地库中与当前播放歌曲相似的一首 */
export interface ISimilarityMatch {
    /** platform + id */
    key: string;
    platform: string;
    id: string;
    title: string;
    artist: string;
    album?: string;
    duration?: number;
    localPath: string;
    size?: number;
    /** 0–1 */
    similarity: number;
    /** 自动识别的版本差异（翻唱 / 中英文 / 版本关键词） */
    versionReason: VersionReason | null;
    /** 用户手动标记过「不同版本」 */
    isMarkedVersion: boolean;
    /** 自动识别或手动标记为不同版本 */
    isVersioned: boolean;
    /** 本地库里就是当前播放的同一首（同 platform+id 或同路径） */
    isSameItem: boolean;
}

/**
 * waiting：缓存还没覆盖前 120 秒，先等待；
 * checking：正在比对；
 * done：比对完成，看 verdict；
 * error：真正的工具/文件错误，中性展示，不用红色。
 */
export type SimilarityStatus = 'waiting' | 'checking' | 'done' | 'error';

/**
 * clean：本地库没有相似歌曲（绿色）；
 * versioned：有相似版本，但已标记/识别为不同版本（黄色）；
 * duplicate：有相似歌曲且没有标记为不同版本（红色）。
 */
export type SimilarityVerdict = 'clean' | 'versioned' | 'duplicate';

export interface ISimilarityState {
    status: SimilarityStatus;
    /** 仅在 status === 'done' 时有意义 */
    verdict?: SimilarityVerdict;
    /** 本次结果使用的音纹采样时长；配置变化后旧结果需要重算 */
    sampleSeconds?: number;
    /** 触发检测时的前台缓存 key（同歌不同音质只保留最后一次结果） */
    cacheKey: string;
    matches: ISimilarityMatch[];
    /** 指纹比对进度 */
    done: number;
    total: number;
    error?: string;
    checkedAt?: number;
}
