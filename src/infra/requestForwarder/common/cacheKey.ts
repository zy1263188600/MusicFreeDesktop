/**
 * 播放缓存 key 的公共构造规则。
 *
 * key 只由「平台 + 歌曲 id + 音质」组成，不包含临时签名 URL：
 * 同一首歌的播放地址会刷新，但内容不变，缓存应继续复用。
 */
const SEPARATOR = '\u0001';

export function buildPlayCacheKey(
    platform: string | undefined,
    id: string | number | undefined,
    quality: string | undefined,
): string {
    return [platform ?? '', String(id ?? ''), quality ?? 'unknown'].join(SEPARATOR);
}
