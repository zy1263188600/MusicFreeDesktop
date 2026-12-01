/** IPC 通道 */
export const IPC = {
    GET_INFO: '@infra/request-forwarder/get-info',
    INFO_CHANGED: '@infra/request-forwarder/info-changed',
    GET_CACHE_INFO: '@infra/request-forwarder/get-cache-info',
    GET_CACHE_ENTRIES: '@infra/request-forwarder/get-cache-entries',
    DELETE_CACHE_ENTRIES: '@infra/request-forwarder/delete-cache-entries',
    CLEAR_CACHE: '@infra/request-forwarder/clear-cache',
    /** worker 已缓存前 120 秒，通知渲染进程计算音纹并与本地库比对 */
    FINGERPRINT_READY: '@infra/request-forwarder/fingerprint-ready',
    /** 当前歌曲的播放缓存进度 */
    CACHE_PROGRESS: '@infra/request-forwarder/cache-progress',
    /** 渲染进程通知主进程：某首歌开始播放，允许重新检测 */
    PLAYBACK_STARTED: '@infra/request-forwarder/playback-started',
    /** 渲染进程回报播放器读到的真实时长 */
    UPDATE_CACHE_DURATION: '@infra/request-forwarder/update-cache-duration',
} as const;

/** contextBridge key */
export const CONTEXT_BRIDGE_KEY = '@infra/request-forwarder';

/** 代理 URL 中携带访问令牌的查询参数名 */
export const TOKEN_PARAM = 'token';

/** 代理 URL 中携带播放缓存 key 的查询参数名 */
export const CACHE_KEY_PARAM = 'cacheKey';

/** 代理 URL 中携带歌曲时长（秒）的查询参数名，供缓存计算前 120 秒前缀 */
export const DURATION_PARAM = 'duration';

/** 播放缓存目录名（位于 userData 下） */
export const PLAY_CACHE_DIR_NAME = 'play-cache';
