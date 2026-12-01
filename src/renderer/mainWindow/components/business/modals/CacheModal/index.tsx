import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw, Trash2 } from 'lucide-react';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { StatusPlaceholder } from '@renderer/mainWindow/components/ui/StatusPlaceholder';
import { SongTable } from '@renderer/mainWindow/components/business/SongTable';
import type { RowInteractionDetail } from '@renderer/mainWindow/components/business/SongTable';
import { showModal } from '@renderer/mainWindow/components/ui/Modal/modalManager';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { RequestStatus } from '@common/constant';
import formatFileSize from '@common/formatFileSize';
import requestForwarder from '@infra/requestForwarder/renderer';
import musicSheet from '@infra/musicSheet/renderer';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import {
    clearPlayCacheProgress,
    clearPlayCacheProgressFor,
} from '@renderer/mainWindow/core/playCacheProgress/store';
import type { IPlayCacheEntryInfo } from '@appTypes/infra/requestForwarder';
import './index.scss';

interface CacheGroup {
    platform: string;
    musicId: string;
    entries: IPlayCacheEntryInfo[];
    receivedBytes: number;
    totalBytes: number;
    complete: boolean;
    lastAccess: number;
}

type CacheRow = IMusic.IMusicItemBase & {
    __cache: CacheGroup;
    __playable: boolean;
};

export interface CacheModalProps {
    close: () => void;
    /** 关闭后通知调用方刷新占用等外部状态 */
    onClose?: () => void;
}

const QUALITY_KEYS = new Set(['low', 'standard', 'high', 'super']);

function mediaKey(platform: string, id: string | number): string {
    return `${platform}\u0001${String(id)}`;
}

function groupEntries(entries: IPlayCacheEntryInfo[]): CacheGroup[] {
    const groups = new Map<string, CacheGroup>();
    for (const entry of entries) {
        const key = mediaKey(entry.platform, entry.musicId);
        const existing = groups.get(key);
        if (existing) {
            existing.entries.push(entry);
            existing.receivedBytes += entry.receivedBytes;
            existing.totalBytes += entry.totalBytes;
            existing.complete = existing.complete && entry.complete;
            existing.lastAccess = Math.max(existing.lastAccess, entry.lastAccess);
        } else {
            groups.set(key, {
                platform: entry.platform,
                musicId: entry.musicId,
                entries: [entry],
                receivedBytes: entry.receivedBytes,
                totalBytes: entry.totalBytes,
                complete: entry.complete,
                lastAccess: entry.lastAccess,
            });
        }
    }
    return [...groups.values()].sort((a, b) => b.lastAccess - a.lastAccess);
}

/**
 * 歌曲缓存弹窗
 *
 * 从播放设置的「查看歌曲缓存」打开；列出缓存条目，支持单首删除、清空全部和刷新。
 * 同一首歌的多个音质缓存合并为一行，删除时一并移除。
 */
export default function CacheModal({ close, onClose }: CacheModalProps) {
    const { t } = useTranslation();
    const [status, setStatus] = useState<RequestStatus>(RequestStatus.Pending);
    const [rows, setRows] = useState<CacheRow[]>([]);
    const [totalBytes, setTotalBytes] = useState(0);
    const [tableScrollEl, setTableScrollEl] = useState<HTMLDivElement | null>(null);

    const handleClose = useCallback(() => {
        onClose?.();
        close();
    }, [close, onClose]);

    const load = useCallback(async () => {
        setStatus(RequestStatus.Pending);
        try {
            const entries = await requestForwarder.getCacheEntries();
            const groups = groupEntries(entries);
            const keys = groups.map((group) => ({
                platform: group.platform,
                id: group.musicId,
            }));

            let rawItems: IMusic.IMusicItem[] = [];
            if (keys.length > 0) {
                try {
                    rawItems = await musicSheet.getRawMusicItems(keys);
                } catch {
                    // 歌曲信息查询失败不影响缓存条目展示
                }
            }
            const rawMap = new Map(
                rawItems.map((item) => [mediaKey(item.platform, item.id), item]),
            );

            const nextRows: CacheRow[] = groups.map((group) => {
                const raw = rawMap.get(mediaKey(group.platform, group.musicId));
                return {
                    platform: group.platform,
                    id: group.musicId,
                    title: raw?.title || t('settings.cache.unknown_song'),
                    artist: raw?.artist ?? '',
                    album: raw?.album ?? '',
                    duration: raw?.duration ?? 0,
                    artwork: raw?.artwork,
                    __cache: group,
                    __playable: !!raw,
                };
            });

            setRows(nextRows);
            setTotalBytes(entries.reduce((sum, entry) => sum + entry.receivedBytes, 0));
            setStatus(RequestStatus.Done);
        } catch {
            setStatus(RequestStatus.Error);
        }
    }, [t]);

    useEffect(() => {
        void load();
    }, [load]);

    const qualityLabel = useCallback(
        (quality: string) => {
            return QUALITY_KEYS.has(quality) ? t(`quality.${quality}`) : quality;
        },
        [t],
    );

    const handleDelete = useCallback(
        (group: CacheGroup, title: string) => {
            showModal('ConfirmModal', {
                title: t('settings.cache.delete_title'),
                message: t('settings.cache.delete_message', { title }),
                description: group.entries.map((entry) => qualityLabel(entry.quality)).join(' / '),
                confirmDanger: true,
                onConfirm: async () => {
                    try {
                        const deleted = await requestForwarder.deleteCacheEntries(
                            group.entries.map((entry) => entry.cacheKey),
                        );
                        if (deleted > 0) {
                            clearPlayCacheProgressFor(group.platform, group.musicId);
                            showToast(t('settings.cache.deleted'));
                            await load();
                        } else {
                            showToast(t('settings.cache.delete_failed'));
                        }
                    } catch {
                        showToast(t('settings.cache.delete_failed'));
                    }
                },
            });
        },
        [load, qualityLabel, t],
    );

    const handleClearAll = useCallback(() => {
        showModal('ConfirmModal', {
            title: t('settings.cache.clear_title'),
            message: t('settings.cache.clear_message'),
            description: t('settings.cache.clear_desc'),
            confirmDanger: true,
            onConfirm: async () => {
                await requestForwarder.clearCache();
                clearPlayCacheProgress();
                showToast(t('settings.cache.cleared'));
                await load();
            },
        });
    }, [load, t]);

    const handleRowDoubleClick = useCallback(({ item }: RowInteractionDetail) => {
        const row = item as CacheRow;
        if (!row.__playable) return;
        void trackPlayer.playMusic(row as IMusic.IMusicItem);
    }, []);

    const statusColumn = useCallback(
        (item: IMusic.IMusicItemBase) => {
            const row = item as CacheRow;
            const group = row.__cache;
            const qualities = [
                ...new Set(group.entries.map((entry) => qualityLabel(entry.quality))),
            ].join(' / ');

            return (
                <div className="cache-modal__status" onClick={(e) => e.stopPropagation()}>
                    <div className="cache-modal__status-text">
                        <span className="cache-modal__size">
                            {formatFileSize(group.receivedBytes)}
                        </span>
                        <span
                            className="cache-modal__sub"
                            title={`${formatFileSize(group.receivedBytes)} / ${formatFileSize(group.totalBytes)}`}
                        >
                            {qualities}
                            {!group.complete ? ` · ${t('settings.cache.partial')}` : ''}
                        </span>
                    </div>
                    <Button
                        variant="icon"
                        size="sq"
                        title={t('settings.cache.delete')}
                        aria-label={t('settings.cache.delete')}
                        icon={<Trash2 width={14} height={14} />}
                        onClick={(e) => {
                            e.stopPropagation();
                            handleDelete(group, row.title);
                        }}
                    />
                </div>
            );
        },
        [handleDelete, qualityLabel, t],
    );

    return (
        <Modal
            open
            onClose={handleClose}
            title={t('settings.section_name.cache')}
            subtitle={t('settings.cache.subtitle')}
            size="lg"
            footer={
                <>
                    <Button variant="secondary" danger onClick={handleClearAll}>
                        {t('settings.cache.clear_all')}
                    </Button>
                    <Button onClick={handleClose}>{t('common.close')}</Button>
                </>
            }
        >
            <div className="cache-modal__toolbar">
                <span className="cache-modal__total">
                    {t('settings.cache.total', { size: formatFileSize(totalBytes) })}
                </span>
                <Button
                    variant="secondary"
                    size="sm"
                    icon={<RefreshCw width={14} height={14} />}
                    onClick={() => void load()}
                >
                    {t('settings.cache.refresh')}
                </Button>
            </div>

            {status === RequestStatus.Pending && <StatusPlaceholder status={status} />}

            {status === RequestStatus.Error && (
                <StatusPlaceholder status={status} onRetry={() => void load()} />
            )}

            {status === RequestStatus.Done && rows.length === 0 && (
                <StatusPlaceholder
                    status={RequestStatus.Done}
                    isEmpty
                    emptyTitle={t('settings.cache.empty_title')}
                    emptyDescription={t('settings.cache.empty_desc')}
                />
            )}

            {status === RequestStatus.Done && rows.length > 0 && (
                <div ref={setTableScrollEl} className="cache-modal__table">
                    {tableScrollEl && (
                        <SongTable
                            data={rows}
                            requestStatus={RequestStatus.Done}
                            statusColumn={statusColumn}
                            statusColumnHeader={t('settings.cache.size_column')}
                            statusColumnWidth={190}
                            hideColumns={['index', 'album', 'platform', 'duration']}
                            showActiveIndicator={false}
                            enableSort
                            scrollParent={tableScrollEl}
                            onRowDoubleClick={handleRowDoubleClick}
                        />
                    )}
                </div>
            )}
        </Modal>
    );
}
