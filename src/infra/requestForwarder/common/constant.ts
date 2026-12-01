/** IPC 通道 */
export const IPC = {
    GET_INFO: '@infra/request-forwarder/get-info',
    INFO_CHANGED: '@infra/request-forwarder/info-changed',
    GET_CACHE_INFO: '@infra/request-forwarder/get-cache-info',
    GET_CACHE_ENTRIES: '@infra/request-forwarder/get-cache-entries',
    DELETE_CACHE_ENTRIES: '@infra/request-forwarder/delete-cache-entries',
    CLEAR_CACHE: '@infra/request-forwarder/clear-cache',
} as const;

/** contextBridge key */
export const CONTEXT_BRIDGE_KEY = '@infra/request-forwarder';

/** 代理 URL 中携带访问令牌的查询参数名 */
export const TOKEN_PARAM = 'token';

/** 代理 URL 中携带播放缓存 key 的查询参数名 */
export const CACHE_KEY_PARAM = 'cacheKey';

/** 播放缓存目录名（位于 userData 下） */
export const PLAY_CACHE_DIR_NAME = 'play-cache';
