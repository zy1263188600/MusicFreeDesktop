/**
 * requestForwarder — Preload 层
 *
 * 向渲染进程暴露代理服务器连接信息查询和变更监听接口。
 * 主窗口和辅助窗口共用此 preload。
 */

import { contextBridge, ipcRenderer } from 'electron';
import type {
    IPlayCacheEntryInfo,
    IPlayCacheFingerprintReady,
    IPlayCacheInfo,
    IPlayCacheProgress,
    IRequestForwarderInfo,
} from '@appTypes/infra/requestForwarder';
import { IPC, CONTEXT_BRIDGE_KEY } from './common/constant';

const mod = {
    /** 查询当前代理服务器连接信息（端口 + 令牌），未就绪时为 null */
    getInfo: (): Promise<IRequestForwarderInfo | null> => ipcRenderer.invoke(IPC.GET_INFO),

    /** 监听连接信息变更（worker 重启后端口可能改变，退出期间为 null） */
    onInfoChanged: (callback: (info: IRequestForwarderInfo | null) => void): (() => void) => {
        const handler = (_event: unknown, info: IRequestForwarderInfo | null) => {
            callback(info);
        };
        ipcRenderer.on(IPC.INFO_CHANGED, handler);
        return () => {
            ipcRenderer.removeListener(IPC.INFO_CHANGED, handler);
        };
    },

    /** 播放缓存占用信息 */
    getCacheInfo: (): Promise<IPlayCacheInfo> => ipcRenderer.invoke(IPC.GET_CACHE_INFO),

    /** 播放缓存条目列表 */
    getCacheEntries: (): Promise<IPlayCacheEntryInfo[]> =>
        ipcRenderer.invoke(IPC.GET_CACHE_ENTRIES),

    /** 删除指定缓存 key，返回实际删除数 */
    deleteCacheEntries: (cacheKeys: string[]): Promise<number> =>
        ipcRenderer.invoke(IPC.DELETE_CACHE_ENTRIES, cacheKeys),

    /** 清空播放缓存 */
    clearCache: (): Promise<IPlayCacheInfo> => ipcRenderer.invoke(IPC.CLEAR_CACHE),

    /** 通知主进程某首歌开始播放，允许 worker 重新检测（用于失败重试） */
    notifyPlaybackStarted: (cacheKey: string): void => {
        ipcRenderer.send(IPC.PLAYBACK_STARTED, cacheKey);
    },

    /** 回写播放器读到的音频真实时长（插件元数据可能为 null） */
    updateCacheDuration: (cacheKey: string, duration: number): void => {
        ipcRenderer.send(IPC.UPDATE_CACHE_DURATION, cacheKey, duration);
    },

    /** 监听当前歌曲的播放缓存进度 */
    onCacheProgress: (callback: (payload: IPlayCacheProgress) => void): (() => void) => {
        const handler = (_event: unknown, payload: IPlayCacheProgress) => {
            callback(payload);
        };
        ipcRenderer.on(IPC.CACHE_PROGRESS, handler);
        return () => {
            ipcRenderer.removeListener(IPC.CACHE_PROGRESS, handler);
        };
    },

    /** 监听「前 120 秒缓存已齐」事件，用于自动计算音纹并比对本地库 */
    onFingerprintReady: (callback: (payload: IPlayCacheFingerprintReady) => void): (() => void) => {
        const handler = (_event: unknown, payload: IPlayCacheFingerprintReady) => {
            callback(payload);
        };
        ipcRenderer.on(IPC.FINGERPRINT_READY, handler);
        return () => {
            ipcRenderer.removeListener(IPC.FINGERPRINT_READY, handler);
        };
    },
};

contextBridge.exposeInMainWorld(CONTEXT_BRIDGE_KEY, mod);
