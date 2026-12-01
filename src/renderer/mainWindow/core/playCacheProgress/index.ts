/**
 * 播放缓存进度 — 初始化
 *
 * 订阅 requestForwarder worker 的缓存进度广播，供 PlayerBar 进度条展示。
 */
import requestForwarder from '@infra/requestForwarder/renderer';
import { setPlayCacheProgress } from './store';

class PlayCacheProgressService {
    private unsubscribe: (() => void) | null = null;
    private isSetup = false;

    setup(): void {
        if (this.isSetup) return;
        this.isSetup = true;
        this.unsubscribe = requestForwarder.onCacheProgress(setPlayCacheProgress);
    }

    dispose(): void {
        this.unsubscribe?.();
        this.unsubscribe = null;
        this.isSetup = false;
    }
}

const playCacheProgress = new PlayCacheProgressService();
export default playCacheProgress;
