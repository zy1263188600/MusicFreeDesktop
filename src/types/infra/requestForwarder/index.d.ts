/**
 * Request Forwarder 模块
 *
 * 在 UtilityProcess 中运行本地 HTTP 代理服务器，
 * 使 <audio> 等标签能间接发起带自定义 HTTP Header 的请求。
 * 带 cacheKey 的请求会走播放缓存：同一份字节供播放、下载、指纹共享。
 */

/** 代理服务器连接信息（端口 + 访问令牌），渲染进程据此构建代理 URL */
export interface IRequestForwarderInfo {
    port: number;
    token: string;
}

/** 播放缓存统计信息 */
export interface IPlayCacheInfo {
    /** 缓存目录绝对路径 */
    path: string;
    /** 目录总占用字节数 */
    sizeBytes: number;
    /** 完整/部分缓存条目数 */
    entries: number;
}

/** 单条播放缓存（设置页缓存管理用） */
export interface IPlayCacheEntryInfo {
    /** 完整缓存 key：platform + id + quality */
    cacheKey: string;
    platform: string;
    musicId: string;
    quality: string;
    /** 音频总字节数 */
    totalBytes: number;
    /** 已缓存字节数 */
    receivedBytes: number;
    /** 是否所有块都已缓存 */
    complete: boolean;
    createdAt: number;
    lastAccess: number;
    contentType: string;
}

/** 主进程重新获取到的音源 */
export interface ISourceRefreshResult {
    url: string;
    headers?: Record<string, string>;
    quality?: string;
}

/**
 * 播放缓存已覆盖前 120 秒（或整曲），可以计算音纹并与本地库比对。
 * previewPath 是 worker 拼好的、可被 fpcalc 直接读取的前缀文件。
 */
export interface IPlayCacheFingerprintReady {
    cacheKey: string;
    platform: string;
    musicId: string;
    quality: string;
    /** 歌曲元数据时长（秒），用于本地库时长预筛 */
    duration: number;
    /** 从 0 开始的前缀音频文件绝对路径 */
    previewPath: string;
    contentType: string;
    /** 前缀文件是否覆盖整曲（用于在缺少元数据时长时用 fpcalc 时长兜底） */
    isFull: boolean;
    /** 生成该前缀时使用的音纹采样时长（秒） */
    sampleSeconds: number;
}

/** 当前歌曲的播放缓存进度（已落盘字节 / 音频总字节） */
export interface IPlayCacheProgress {
    cacheKey: string;
    platform: string;
    musicId: string;
    quality: string;
    totalBytes: number;
    receivedBytes: number;
    complete: boolean;
}

/** Worker → Main 进程消息 */
export type IWorkerMessage =
    | { type: 'ready'; port: number }
    | { type: 'error'; error: string }
    | { type: 'refresh-source'; requestId: string; cacheKey: string }
    | { type: 'delete-cache-result'; requestId: string; deleted: number }
    | { type: 'fingerprint-ready'; payload: IPlayCacheFingerprintReady }
    | { type: 'cache-progress'; payload: IPlayCacheProgress };

/** Main → Worker 消息 */
export type IMainMessage =
    | { type: 'init'; token: string; cacheDir?: string; fingerprintSeconds?: number }
    | { type: 'shutdown' }
    | { type: 'clear-cache' }
    /** 音纹采样时长变化：清掉旧前缀文件和已通知标记 */
    | { type: 'set-fingerprint-seconds'; seconds: number }
    | {
          type: 'refresh-source-result';
          requestId: string;
          source?: ISourceRefreshResult;
          error?: string;
      }
    | { type: 'delete-cache'; requestId: string; cacheKeys: string[] }
    | { type: 'update-proxy'; proxyUrl: string | null }
    /** 某首歌开始播放：清除该 key 的已通知标记，允许重新检测（用于失败重试） */
    | { type: 'playback-started'; cacheKey: string }
    /** 播放器拿到音频真实时长后回写缓存条目，用于计算采样前缀字节 */
    | { type: 'update-duration'; cacheKey: string; duration: number };
