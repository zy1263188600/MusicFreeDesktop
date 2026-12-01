// ============================================================================
// ProgressBar — 进度条 + 时间显示（独立订阅 progressAtom，隔离高频更新）
// ============================================================================

import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { useProgress, useCurrentMusic } from '@renderer/mainWindow/core/trackPlayer/hooks';
import { usePlayCachePercent } from '@renderer/mainWindow/core/playCacheProgress/store';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import { ProgressBar as UIProgressBar } from '../../ui/ProgressBar';
import { useProgressDrag } from '@renderer/mainWindow/hooks/useProgressDrag';
import formatDuration from '@common/formatDuration';

// ─── ProgressBar ───

/**
 * 进度条。独立为子组件，隔离高频 timeUpdate → progressAtom 变化，
 * 避免每秒多次触发整个 PlayerBar 重渲染。
 */
const ProgressBar = memo(function ProgressBar() {
    const { t } = useTranslation();
    const progress = useProgress();
    const currentMusic = useCurrentMusic();
    const cachePercent = usePlayCachePercent(currentMusic);
    const [showCacheProgress] = useConfigValue('playCache.showProgress');
    const cachedPercent = showCacheProgress === false ? 0 : cachePercent;
    const { displayValue, handleChange, handleDragStart, handleDragEnd } =
        useProgressDrag(progress);

    const cachedPercentText = Math.round(cachedPercent);
    const cacheTitle =
        cachedPercentText > 0
            ? t('playback.cache_progress', { percent: cachedPercentText })
            : undefined;

    return (
        <UIProgressBar
            className="l-player-bar__progress"
            value={displayValue}
            buffered={cachedPercent}
            title={cacheTitle}
            variant="slim"
            interactive
            onChange={handleChange}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
        />
    );
});

// ─── TimeDisplay ───

/**
 * 时间显示，同样隔离高频 progressAtom 更新。
 */
const TimeDisplay = memo(function TimeDisplay() {
    const progress = useProgress();
    return (
        <span className="l-player-bar__time">
            {formatDuration(progress.currentTime)} / {formatDuration(progress.duration)}
        </span>
    );
});

export { ProgressBar, TimeDisplay };
