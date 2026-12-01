import { useState, useEffect, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderOpen } from 'lucide-react';
import { SettingsCard } from '../components/SettingsCard';
import { SettingRow } from '../components/SettingRow';
import { Select } from '@renderer/mainWindow/components/ui/Select';
import { Toggle } from '@renderer/mainWindow/components/ui/Toggle';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { useAtomValue } from 'jotai/react';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import appConfig from '@infra/appConfig/renderer';
import requestForwarder from '@infra/requestForwarder/renderer';
import systemUtil from '@infra/systemUtil/renderer';
import audioFingerprint from '@infra/audioFingerprint/renderer';
import {
    FINGERPRINT_LENGTH_OPTIONS,
    DEFAULT_FINGERPRINT_SECONDS,
    normalizeFingerprintSeconds,
} from '@infra/audioFingerprint/common/constant';
import similarity from '@renderer/mainWindow/core/similarity';
import {
    clearScanResults,
    scanningAtom,
} from '@renderer/mainWindow/components/business/modals/DuplicateMusicModal/store';
import formatFileSize from '@common/formatFileSize';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { showModal } from '@renderer/mainWindow/components/ui/Modal/modalManager';
import type { IAudioOutputDevice } from '@appTypes/infra/appConfig';
import type { IPlayCacheInfo } from '@appTypes/infra/requestForwarder';

/**
 * 播放设置
 *
 * 配置项：defaultQuality、whenQualityMissing、clickMusicList、
 *         playError、audioOutputDevice、whenDeviceRemoved、caseSensitiveInSearch
 */
export function PlaybackSection() {
    const { t } = useTranslation();
    const [defaultQuality, setDefaultQuality] = useConfigValue('playMusic.defaultQuality');
    const [whenQualityMissing, setWhenQualityMissing] = useConfigValue(
        'playMusic.whenQualityMissing',
    );
    const [clickMusicList, setClickMusicList] = useConfigValue('playMusic.clickMusicList');
    const [playError, setPlayError] = useConfigValue('playMusic.playError');
    const [whenDeviceRemoved, setWhenDeviceRemoved] = useConfigValue('playMusic.whenDeviceRemoved');
    const [caseSensitive, setCaseSensitive] = useConfigValue('playMusic.caseSensitiveInSearch');
    const [cacheEnabled, setCacheEnabled] = useConfigValue('playCache.enabled');
    const [cacheMaxSizeGB, setCacheMaxSizeGB] = useConfigValue('playCache.maxSizeGB');
    const [showCacheProgress, setShowCacheProgress] = useConfigValue('playCache.showProgress');
    const [cacheInfo, setCacheInfo] = useState<IPlayCacheInfo | null>(null);

    // 歌曲去重：指纹缓存
    const [fingerprintCacheDir, setFingerprintCacheDir] = useConfigValue(
        'localMusic.fingerprintCacheDir',
    );
    const [fingerprintSeconds, setFingerprintSeconds] = useConfigValue(
        'localMusic.fingerprintSeconds',
    );
    const sampleSeconds = normalizeFingerprintSeconds(
        fingerprintSeconds ?? DEFAULT_FINGERPRINT_SECONDS,
    );
    const scanning = useAtomValue(scanningAtom);
    const isScanning = Object.keys(scanning).length > 0;
    const [fingerprintCacheSize, setFingerprintCacheSize] = useState(0);

    // 音频输出设备列表
    const [outputDevices, setOutputDevices] = useState<IAudioOutputDevice[]>([]);
    const [selectedDeviceId, setSelectedDeviceId] = useState<string>('default');
    const [audioOutputDevice, setAudioOutputDevice] = useConfigValue('playMusic.audioOutputDevice');

    useEffect(() => {
        navigator.mediaDevices.enumerateDevices().then((devices) => {
            const audioOutputs: IAudioOutputDevice[] = devices
                .filter((d) => d.kind === 'audiooutput')
                .map((d) => ({
                    deviceId: d.deviceId,
                    label: d.label,
                    groupId: d.groupId,
                }));
            setOutputDevices(audioOutputs);
        });
    }, []);

    useEffect(() => {
        if (audioOutputDevice) {
            setSelectedDeviceId(audioOutputDevice.deviceId || 'default');
        }
    }, [audioOutputDevice]);

    const handleDeviceChange = useCallback(
        (deviceId: string) => {
            setSelectedDeviceId(deviceId);
            const device = outputDevices.find((d) => d.deviceId === deviceId);
            if (device) {
                setAudioOutputDevice(device);
            } else {
                // 选择 "系统默认" 时清除已保存的设备
                appConfig.setConfig({ 'playMusic.audioOutputDevice': null });
            }
        },
        [outputDevices, setAudioOutputDevice],
    );

    const deviceOptions = useMemo(
        () => [
            { value: 'default', label: t('settings.playback.system_default') },
            ...outputDevices
                .filter((d) => d.deviceId !== 'default')
                .map((d) => ({
                    value: d.deviceId,
                    label: d.label || d.deviceId,
                })),
        ],
        [outputDevices, t],
    );

    const refreshCacheInfo = useCallback(() => {
        requestForwarder
            .getCacheInfo()
            .then(setCacheInfo)
            .catch(() => {
                // 读不到只影响展示
            });
    }, []);

    useEffect(() => {
        refreshCacheInfo();
    }, [refreshCacheInfo, cacheEnabled]);

    const handleClearCache = useCallback(async () => {
        const info = await requestForwarder.clearCache();
        setCacheInfo(info);
        showToast(t('settings.playback.cache_cleared'));
    }, [t]);

    const handleOpenCacheModal = useCallback(() => {
        showModal('CacheModal', { onClose: refreshCacheInfo });
    }, [refreshCacheInfo]);

    // ── 歌曲去重：指纹缓存 ──
    const refreshFingerprintCacheInfo = useCallback(() => {
        audioFingerprint
            .getCacheInfo()
            .then((info) => setFingerprintCacheSize(info.sizeBytes + (info.marksSizeBytes ?? 0)))
            .catch(() => {
                // 读不到只影响展示
            });
    }, []);

    useEffect(() => {
        refreshFingerprintCacheInfo();
    }, [refreshFingerprintCacheInfo, fingerprintCacheDir]);

    const handleChooseFingerprintCacheDir = useCallback(async () => {
        const result = await systemUtil.showOpenDialog({
            properties: ['openDirectory'],
        });
        if (!result.canceled && result.filePaths[0]) {
            setFingerprintCacheDir(result.filePaths[0]);
        }
    }, [setFingerprintCacheDir]);

    const handleOpenFingerprintCacheDir = useCallback(() => {
        if (fingerprintCacheDir) systemUtil.openPath(fingerprintCacheDir);
    }, [fingerprintCacheDir]);

    const handleClearFingerprintCache = useCallback(async () => {
        await audioFingerprint.clearCache();
        refreshFingerprintCacheInfo();
        showToast(t('settings.deduplicate.cleared'));
    }, [refreshFingerprintCacheInfo, t]);

    const handleSampleSecondsChange = useCallback(
        async (value: string) => {
            const seconds = normalizeFingerprintSeconds(value);
            if (seconds === sampleSeconds || isScanning) return;

            // 旧采样时长的结果/指纹都不能复用
            similarity.reset();
            setFingerprintSeconds(seconds);
            await audioFingerprint.clearCache(true);
            clearScanResults();
            refreshFingerprintCacheInfo();
            showToast(t('settings.deduplicate.sample_changed', { seconds }));
        },
        [sampleSeconds, isScanning, setFingerprintSeconds, refreshFingerprintCacheInfo, t],
    );

    return (
        <>
            <SettingsCard
                title={t('settings.section_name.playback')}
                subtitle={t('settings.playback.subtitle')}
            >
                <SettingRow
                    label={t('settings.playback.default_quality_label')}
                    description={t('settings.playback.default_quality_desc')}
                    control={
                        <Select
                            value={defaultQuality ?? 'standard'}
                            onChange={setDefaultQuality}
                            options={[
                                { value: 'low', label: t('quality.low') },
                                { value: 'standard', label: t('quality.standard') },
                                { value: 'high', label: t('quality.high') },
                                { value: 'super', label: t('quality.super') },
                            ]}
                        />
                    }
                />
                <SettingRow
                    label={t('settings.playback.when_quality_missing_label')}
                    description={t('settings.playback.when_quality_missing_desc')}
                    control={
                        <Select
                            value={whenQualityMissing ?? 'lower'}
                            onChange={setWhenQualityMissing}
                            options={[
                                { value: 'lower', label: t('settings.playback.play_lower') },
                                { value: 'higher', label: t('settings.playback.play_higher') },
                                { value: 'skip', label: t('settings.playback.skip') },
                            ]}
                        />
                    }
                />
                <SettingRow
                    label={t('settings.playback.double_click_label')}
                    description={t('settings.playback.double_click_desc')}
                    control={
                        <Select
                            value={clickMusicList ?? 'replace'}
                            onChange={setClickMusicList}
                            options={[
                                { value: 'normal', label: t('settings.playback.add_to_queue') },
                                { value: 'replace', label: t('settings.playback.replace_queue') },
                            ]}
                        />
                    }
                />
                <SettingRow
                    label={t('settings.playback.play_error_label')}
                    description={t('settings.playback.play_error_desc')}
                    control={
                        <Select
                            value={playError ?? 'skip'}
                            onChange={setPlayError}
                            options={[
                                { value: 'skip', label: t('settings.playback.skip_to_next') },
                                { value: 'pause', label: t('settings.playback.pause') },
                            ]}
                        />
                    }
                />
                <SettingRow
                    label={t('settings.playback.output_device_label')}
                    description={t('settings.playback.output_device_desc')}
                    control={
                        <Select
                            value={selectedDeviceId}
                            onChange={handleDeviceChange}
                            options={deviceOptions}
                        />
                    }
                />
                <SettingRow
                    label={t('settings.playback.device_removed_label')}
                    description={t('settings.playback.device_removed_desc')}
                    control={
                        <Select
                            value={whenDeviceRemoved ?? 'play'}
                            onChange={setWhenDeviceRemoved}
                            options={[
                                { value: 'play', label: t('settings.playback.continue_playing') },
                                { value: 'pause', label: t('settings.playback.pause') },
                            ]}
                        />
                    }
                />
                <SettingRow
                    label={t('settings.playback.case_sensitive_label')}
                    description={t('settings.playback.case_sensitive_desc')}
                    control={
                        <Select
                            value={caseSensitive ? 'true' : 'false'}
                            onChange={(val) => setCaseSensitive(val === 'true')}
                            options={[
                                { value: 'false', label: t('settings.playback.case_insensitive') },
                                { value: 'true', label: t('settings.playback.case_sensitive') },
                            ]}
                        />
                    }
                />
                <SettingRow
                    label={t('settings.playback.cache_enabled_label')}
                    description={t('settings.playback.cache_enabled_desc')}
                    control={<Toggle checked={cacheEnabled ?? true} onChange={setCacheEnabled} />}
                />
                <SettingRow
                    label={t('settings.playback.cache_limit_label')}
                    description={t('settings.playback.cache_limit_desc')}
                    control={
                        <Select
                            value={String(cacheMaxSizeGB ?? 2)}
                            onChange={(val) => setCacheMaxSizeGB(Number(val))}
                            options={[
                                { value: '1', label: '1 GB' },
                                { value: '2', label: '2 GB' },
                                { value: '5', label: '5 GB' },
                                { value: '10', label: '10 GB' },
                            ]}
                        />
                    }
                />
                <SettingRow
                    label={t('settings.playback.cache_progress_label')}
                    description={t('settings.playback.cache_progress_desc')}
                    control={
                        <Toggle
                            checked={showCacheProgress !== false}
                            onChange={setShowCacheProgress}
                        />
                    }
                />
                <SettingRow
                    label={t('settings.playback.cache_size_label')}
                    control={
                        <div className="p-setting__path-picker">
                            <div className="p-setting__path-display">
                                {cacheInfo ? formatFileSize(cacheInfo.sizeBytes) : '--'}
                            </div>
                            <Button variant="secondary" size="sm" onClick={handleOpenCacheModal}>
                                {t('settings.playback.cache_view')}
                            </Button>
                            <Button variant="secondary" size="sm" onClick={handleClearCache}>
                                {t('settings.playback.cache_clear')}
                            </Button>
                        </div>
                    }
                />
            </SettingsCard>
            <SettingsCard
                title={t('settings.section_name.deduplicate')}
                subtitle={t('settings.deduplicate.subtitle')}
            >
                <SettingRow
                    label={t('settings.deduplicate.sample_label')}
                    description={t('settings.deduplicate.sample_desc')}
                    control={
                        <Select
                            value={String(sampleSeconds)}
                            disabled={isScanning}
                            onChange={(val) => void handleSampleSecondsChange(val)}
                            options={FINGERPRINT_LENGTH_OPTIONS.map((seconds) => ({
                                value: String(seconds),
                                label: t('settings.deduplicate.sample_option', { seconds }),
                            }))}
                        />
                    }
                />
                <SettingRow
                    label={t('settings.deduplicate.path_label')}
                    description={t('settings.deduplicate.path_desc')}
                    control={
                        <div className="p-setting__path-picker">
                            <div
                                className="p-setting__path-display p-setting__path-display--clickable"
                                role="button"
                                title={fingerprintCacheDir}
                                onClick={handleOpenFingerprintCacheDir}
                            >
                                {fingerprintCacheDir}
                            </div>
                            <Button
                                variant="secondary"
                                size="sm"
                                onClick={handleChooseFingerprintCacheDir}
                            >
                                {t('settings.deduplicate.path_change')}
                            </Button>
                            <Button
                                variant="icon"
                                size="sq"
                                icon={<FolderOpen width={16} height={16} />}
                                onClick={handleOpenFingerprintCacheDir}
                            />
                        </div>
                    }
                />
                <SettingRow
                    label={t('settings.deduplicate.size_label')}
                    control={
                        <div className="p-setting__path-picker">
                            <div className="p-setting__path-display">
                                {formatFileSize(fingerprintCacheSize)}
                            </div>
                            <Button
                                variant="secondary"
                                size="sm"
                                onClick={handleClearFingerprintCache}
                            >
                                {t('settings.deduplicate.clear')}
                            </Button>
                        </div>
                    }
                />
            </SettingsCard>
        </>
    );
}
