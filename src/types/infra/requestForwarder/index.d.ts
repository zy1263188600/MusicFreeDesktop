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

/** Worker → Main 进程消息 */
export type IWorkerMessage =
    | { type: 'ready'; port: number }
    | { type: 'error'; error: string }
    | { type: 'refresh-source'; requestId: string; cacheKey: string }
    | { type: 'delete-cache-result'; requestId: string; deleted: number };

/** Main → Worker 消息 */
export type IMainMessage =
    | { type: 'init'; token: string; cacheDir?: string }
    | { type: 'shutdown' }
    | { type: 'clear-cache' }
    | {
          type: 'refresh-source-result';
          requestId: string;
          source?: ISourceRefreshResult;
          error?: string;
      }
    | { type: 'delete-cache'; requestId: string; cacheKeys: string[] }
    | { type: 'update-proxy'; proxyUrl: string | null };
