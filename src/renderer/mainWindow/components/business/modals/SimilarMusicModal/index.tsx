/**
 * SimilarMusicModal — 本地库相似歌曲列表
 *
 * 列表样式与「歌曲去重」结果区一致：
 * 显示本地文件、时长、大小、相似度与版本提示，支持独立试听和定位文件。
 * 从下载按钮打开时，底部提供「仍然下载」。
 */
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { StatusPlaceholder } from '@renderer/mainWindow/components/ui/StatusPlaceholder';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { RequestStatus } from '@common/constant';
import formatDuration from '@common/formatDuration';
import formatFileSize from '@common/formatFileSize';
import systemUtil from '@infra/systemUtil/renderer';
import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';
import type { VersionReason } from '@infra/audioFingerprint/common/fingerprint';
import { useSimilarityState } from '@renderer/mainWindow/core/similarity/store';
import type { ISimilarityMatch } from '@renderer/mainWindow/core/similarity/types';
import { usePreviewPlayer } from '../DuplicateMusicModal/usePreviewPlayer';
import DuplicateMiniPlayer from '../DuplicateMusicModal/MiniPlayer';
import type { ScanItem } from '../DuplicateMusicModal/scan';
import '../DuplicateMusicModal/index.scss';
import './index.scss';

export interface SimilarMusicModalProps {
    close: () => void;
    musicItem: IMusic.IMusicItem | IMusicItemSlim;
    /** 从下载按钮打开时传入：确认后继续下载 */
    onConfirmDownload?: () => void | Promise<void>;
}

type TFn = (key: string, opts?: any) => string;

function formatReasonText(t: TFn, reason: VersionReason): string {
    switch (reason.code) {
        case 'keyword':
            return t('local_music.duplicate_reason_keyword', { keyword: reason.keyword ?? '' });
        case 'crosslang':
            return t('local_music.duplicate_reason_crosslang');
        case 'cover':
            return t('local_music.duplicate_reason_cover');
        default:
            return '';
    }
}

function formatFileName(filePath: string): string {
    return filePath.split(/[/\\]/).pop() ?? filePath;
}

function toScanItem(match: ISimilarityMatch): ScanItem {
    return {
        key: match.key,
        title: match.title,
        artist: match.artist,
        album: match.album,
        duration: match.duration,
        localPath: match.localPath,
        size: match.size,
    };
}

export default function SimilarMusicModal({
    close,
    musicItem,
    onConfirmDownload,
}: SimilarMusicModalProps) {
    const { t } = useTranslation();
    const state = useSimilarityState(musicItem);
    const preview = usePreviewPlayer();
    const [downloading, setDownloading] = useState(false);

    const matches = state?.matches ?? [];
    const previewTracks = matches.map(toScanItem);
    const previewingKey = preview.state.current?.key ?? null;
    const bestPercent = matches.length
        ? Math.round(Math.max(...matches.map((m) => m.similarity)) * 100)
        : 0;
    const isChecking = state?.status === 'checking';
    const isWaiting = state?.status === 'waiting';
    const verdict =
        state?.verdict ??
        (state?.status === 'done' ? (matches.length ? 'duplicate' : 'clean') : undefined);
    const percent =
        isChecking && state.total > 0 ? Math.round((state.done / state.total) * 100) : 0;

    const handleClose = useCallback(() => {
        preview.stop();
        close();
    }, [close, preview]);

    const handleConfirmDownload = useCallback(async () => {
        if (!onConfirmDownload || downloading) return;
        setDownloading(true);
        try {
            await onConfirmDownload();
            handleClose();
        } catch {
            showToast(t('similarity.download_failed'), { type: 'warn' });
        } finally {
            setDownloading(false);
        }
    }, [downloading, handleClose, onConfirmDownload, t]);

    return (
        <Modal
            open
            onClose={handleClose}
            title={t('similarity.modal_title')}
            subtitle={
                <>
                    {musicItem.title}
                    {musicItem.artist ? ` · ${musicItem.artist}` : ''}
                </>
            }
            size="lg"
            footer={
                <div className="duplicate-music-modal__footer">
                    <DuplicateMiniPlayer
                        state={preview.state}
                        onToggle={preview.toggle}
                        onNext={preview.next}
                        onSeek={preview.seekTo}
                    />
                    <Button variant="secondary" onClick={handleClose} disabled={downloading}>
                        {t('common.close')}
                    </Button>
                    {onConfirmDownload && (
                        <Button
                            variant={verdict === 'duplicate' ? 'secondary' : 'primary'}
                            danger={verdict === 'duplicate'}
                            loading={downloading}
                            onClick={handleConfirmDownload}
                        >
                            {t('similarity.confirm_download')}
                        </Button>
                    )}
                </div>
            }
        >
            <div className="duplicate-music-modal similar-music-modal">
                {(onConfirmDownload || (verdict && verdict !== 'clean' && matches.length > 0)) && (
                    <div
                        className={`similar-music-modal__hint${
                            verdict === 'duplicate'
                                ? ' is-duplicate'
                                : verdict === 'versioned'
                                  ? ' is-versioned'
                                  : ''
                        }`}
                    >
                        {matches.length > 0
                            ? verdict === 'versioned'
                                ? t('similarity.banner_versioned', {
                                      count: matches.length,
                                      percent: bestPercent,
                                  })
                                : t(
                                      onConfirmDownload
                                          ? 'similarity.download_hint_found'
                                          : 'similarity.banner_duplicate',
                                      {
                                          count: matches.length,
                                          percent: bestPercent,
                                      },
                                  )
                            : t('similarity.download_hint')}
                    </div>
                )}

                {isWaiting ? (
                    <div className="similar-music-modal__state">
                        {state?.error === 'missing-duration'
                            ? t('similarity.modal_waiting_missing_meta')
                            : t('similarity.modal_waiting')}
                    </div>
                ) : isChecking ? (
                    <div className="duplicate-music-modal__progress">
                        <span className="duplicate-music-modal__progress-label">
                            {t('similarity.modal_checking')} {state.done}/{state.total}
                        </span>
                        <div className="duplicate-music-modal__progress-bar">
                            <span style={{ width: `${percent}%` }} />
                        </div>
                    </div>
                ) : (
                    <div className="duplicate-music-modal__results">
                        <div className="duplicate-music-modal__groups">
                            <div className="duplicate-music-modal__groups-header">
                                {matches.length > 0
                                    ? t('similarity.groups_title', {
                                          count: matches.length,
                                          percent: bestPercent,
                                      })
                                    : t('similarity.modal_title')}
                            </div>
                            {matches.length === 0 ? (
                                <StatusPlaceholder
                                    status={RequestStatus.Done}
                                    isEmpty
                                    emptyTitle={
                                        state?.status === 'error'
                                            ? t('similarity.modal_error_title')
                                            : t('similarity.modal_empty_title')
                                    }
                                    emptyDescription={
                                        state?.status === 'error'
                                            ? `${t('similarity.modal_error_desc')}${
                                                  state.error ? `：${state.error}` : ''
                                              }`
                                            : t('similarity.modal_empty_desc')
                                    }
                                />
                            ) : (
                                <div className="duplicate-music-modal__group">
                                    <div className="duplicate-music-modal__group-header">
                                        <span>
                                            {t('similarity.group_summary', {
                                                count: matches.length,
                                                percent: bestPercent,
                                            })}
                                        </span>
                                        <span>{t('similarity.threshold_hint')}</span>
                                    </div>
                                    {matches.map((match) => (
                                        <div
                                            key={match.key}
                                            role="button"
                                            className={`duplicate-music-modal__row${
                                                previewingKey === match.key ? ' is-previewing' : ''
                                            }`}
                                            onClick={() =>
                                                preview.play(toScanItem(match), previewTracks)
                                            }
                                        >
                                            <span className="duplicate-music-modal__titles">
                                                <span className="duplicate-music-modal__title-row">
                                                    <span className="duplicate-music-modal__title">
                                                        {match.title}
                                                        {match.artist ? ` - ${match.artist}` : ''}
                                                    </span>
                                                    {match.isSameItem && (
                                                        <span className="similar-music-modal__same">
                                                            {t('similarity.same_item')}
                                                        </span>
                                                    )}
                                                    {match.isMarkedVersion && (
                                                        <span className="similar-music-modal__marked">
                                                            {t('similarity.marked_version')}
                                                        </span>
                                                    )}
                                                    {match.versionReason && (
                                                        <span className="similar-music-modal__version">
                                                            {formatReasonText(
                                                                t,
                                                                match.versionReason,
                                                            )}
                                                        </span>
                                                    )}
                                                    <span
                                                        className={`similar-music-modal__match${
                                                            match.isVersioned
                                                                ? ' is-versioned'
                                                                : ' is-duplicate'
                                                        }`}
                                                    >
                                                        {Math.round(match.similarity * 100)}%
                                                    </span>
                                                    <span className="duplicate-music-modal__meta">
                                                        {formatDuration(match.duration)}
                                                    </span>
                                                </span>
                                                <span className="duplicate-music-modal__file-row">
                                                    <span className="duplicate-music-modal__file-name">
                                                        {formatFileName(match.localPath)}
                                                    </span>
                                                    <span className="duplicate-music-modal__meta">
                                                        {match.size !== undefined
                                                            ? formatFileSize(match.size)
                                                            : ''}
                                                    </span>
                                                </span>
                                            </span>
                                            <button
                                                type="button"
                                                className="duplicate-music-modal__action"
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    preview.play(toScanItem(match), previewTracks);
                                                }}
                                            >
                                                {t('local_music.duplicate_preview')}
                                            </button>
                                            <button
                                                type="button"
                                                className="duplicate-music-modal__action"
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    systemUtil.showItemInFolder(match.localPath);
                                                }}
                                            >
                                                {t('local_music.reveal_in_explorer')}
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    </div>
                )}

                {!isChecking && (
                    <div className="similar-music-modal__footnote">{t('similarity.footnote')}</div>
                )}
            </div>
        </Modal>
    );
}
