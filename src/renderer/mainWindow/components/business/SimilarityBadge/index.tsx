import { useTranslation } from 'react-i18next';
import { useCallback, useEffect } from 'react';
import { CircleCheck, CircleHelp, Clock3, Fingerprint, LoaderCircle } from 'lucide-react';
import { cn } from '@common/cn';
import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';
import { showModal } from '@renderer/mainWindow/components/ui/Modal/modalManager';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { similarityKey, useSimilarityState } from '@renderer/mainWindow/core/similarity/store';
import './index.scss';

/** 防止切歌再回来时对同一条结果重复弹 toast */
const notifiedResults = new Set<string>();
/** 超过这个时间的旧结果不再弹 toast（用户重新播放时安静展示徽标即可） */
const TOAST_FRESH_MS = 30_000;

export interface SimilarityBadgeProps {
    musicItem: IMusic.IMusicItem | IMusicItemSlim;
    className?: string;
}

/**
 * SimilarityBadge — 播放界面的本地库比对结果
 *
 * 未检测时不占位；检测中显示 loading；有相似歌曲时以警示色显示最高相似度，
 * 点击打开与去重页面同款的相似歌曲列表。
 */
export function SimilarityBadge({ musicItem, className }: SimilarityBadgeProps) {
    const { t } = useTranslation();
    const state = useSimilarityState(musicItem);

    const openList = useCallback(() => {
        showModal('SimilarMusicModal', { musicItem });
    }, [musicItem]);

    const handleClick = useCallback(() => {
        if (!state) return;
        openList();
    }, [state, openList]);

    // 检测刚出结果时提示一次；点击「查看」打开相似歌曲列表
    useEffect(() => {
        if (!state || state.status !== 'done' || state.matches.length === 0) return;
        if (!state.checkedAt || Date.now() - state.checkedAt > TOAST_FRESH_MS) return;
        const signature = `${similarityKey(musicItem.platform, musicItem.id)}:${state.checkedAt}`;
        if (notifiedResults.has(signature)) return;
        notifiedResults.add(signature);

        const isVersioned = state.verdict === 'versioned';
        showToast(
            t(isVersioned ? 'similarity.toast_versioned' : 'similarity.toast_found', {
                count: state.matches.length,
                percent: Math.round(state.matches[0].similarity * 100),
            }),
            {
                type: isVersioned ? 'warn' : 'danger',
                actionLabel: t('similarity.toast_view'),
                onAction: openList,
            },
        );
    }, [musicItem.platform, musicItem.id, openList, state, t]);

    if (!state) return null;

    const best = state.matches[0];
    const bestPercent = best ? Math.round(best.similarity * 100) : 0;
    const verdict =
        state.verdict ??
        (state.status === 'done' ? (state.matches.length ? 'duplicate' : 'clean') : undefined);
    let icon = <Fingerprint size={12} />;
    let text = '';
    let tip = '';
    let modifier = 'is-checking';

    if (state.status === 'waiting') {
        modifier = 'is-waiting';
        icon = <Clock3 size={12} />;
        text = t('similarity.badge_waiting');
        tip = t('similarity.tip_waiting');
    } else if (state.status === 'checking') {
        modifier = 'is-checking';
        icon = <LoaderCircle size={12} className="similarity-badge__spin" />;
        text = t('similarity.badge_checking');
        tip = t('similarity.tip_checking', {
            done: state.done,
            total: state.total,
        });
    } else if (state.status === 'error') {
        modifier = 'is-error';
        icon = <CircleHelp size={12} />;
        text = t('similarity.badge_error');
        tip = state.error
            ? `${t('similarity.tip_error')}（${state.error}）`
            : t('similarity.tip_error');
    } else if (verdict === 'versioned' && best) {
        modifier = 'is-versioned';
        icon = <Fingerprint size={12} />;
        text = t('similarity.badge_found', { percent: bestPercent });
        tip = t('similarity.tip_versioned', {
            count: state.matches.length,
            percent: bestPercent,
        });
    } else if (verdict === 'duplicate' && best) {
        modifier = 'is-duplicate';
        icon = <Fingerprint size={12} />;
        text = t('similarity.badge_found', { percent: bestPercent });
        tip = t('similarity.tip_duplicate', {
            count: state.matches.length,
            percent: bestPercent,
        });
    } else {
        modifier = 'is-clean';
        icon = <CircleCheck size={12} />;
        text = t('similarity.badge_none');
        tip = t('similarity.tip_none');
    }

    return (
        <button
            type="button"
            className={cn('similarity-badge', modifier, className)}
            title={tip}
            aria-label={tip}
            onClick={(e) => {
                e.stopPropagation();
                handleClick();
            }}
        >
            <span className="similarity-badge__icon">{icon}</span>
            <span className="similarity-badge__text">{text}</span>
        </button>
    );
}

export default SimilarityBadge;
