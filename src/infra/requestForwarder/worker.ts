/**
 * requestForwarder — Worker
 *
 * 运行在 Electron UtilityProcess 中的 HTTP 代理服务器。
 * 接收带有 token/url/headers 查询参数的 GET 请求，
 * 以 GET 方式转发到目标服务器并将响应流式回传客户端。
 *
 * 安全约束：
 * - 仅监听 127.0.0.1，局域网不可达
 * - 每个请求必须携带主进程下发的随机 token，否则 403。
 *   本机任意网页都能向 127.0.0.1 发请求，没有 token 即成为任意网页可用的 SSRF 跳板
 * - 不返回 CORS 头：唯一调用方是 <audio src>（no-cors 加载），不需要跨源读取
 * - 仅转发 http/https，且方法固定为 GET
 * - 上游重定向由本服务跟随（保留插件 headers），跨源时仅保留非凭据类白名单头
 */

import http from 'http';
import https from 'https';
import crypto from 'crypto';
import path from 'path';
import fsp from 'fs/promises';
import { pipeline } from 'stream';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type {
    IWorkerMessage,
    IMainMessage,
    ISourceRefreshResult,
} from '@appTypes/infra/requestForwarder';
import { safeParse } from '@common/safeSerialize';
import { CACHE_KEY_PARAM, DURATION_PARAM, TOKEN_PARAM } from './common/constant';
import { PlayCacheStore, readCacheMetaFiles, type IPlayCacheEntry } from './common/cacheStore';
import { handleCachedRequest } from './common/cacheProxy';
import { parsePlayCacheKey } from './common/cacheKey';
import {
    DEFAULT_FINGERPRINT_SECONDS,
    normalizeFingerprintSeconds,
} from '@infra/audioFingerprint/common/constant';

const DEFAULT_PORT = 52735;
const MAX_PORT_RETRIES = 20;

/**
 * 逐跳（hop-by-hop）头：仅描述「单段连接」，由代理这一跳消费，
 * 不能原样转发到另一段连接（RFC 7230 §6.1）。转发前必须剔除，
 * 让下游连接自行决定其传输编码与连接管理，避免 chunked/Content-Length 冲突。
 */
const HOP_BY_HOP_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
]);

/** 上游空闲超时：源站接受连接后若该时长内无数据收发则回收（活跃流式会自动重置计时） */
const UPSTREAM_IDLE_TIMEOUT_MS = 30_000;

/**
 * 上游重定向在 worker 内跟随，而不是交给 <audio> 自行跟随：
 * 后者会丢失插件指定的 headers（Referer/User-Agent/Cookie 等，CDN 防盗链常依赖），
 * 且相对地址的 Location 会被解析到本服务、因缺少 token 被拒。
 */
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;

/**
 * 跨源重定向时仅转发的请求头：CDN 防盗链依赖的 UA/Referer 与分段请求所需头。
 * 其余（Authorization/Cookie/X-Api-Key 等插件凭据）一律不带给重定向目标，host 按新目标重算。
 */
const CROSS_ORIGIN_ALLOWED_HEADERS = new Set([
    'user-agent',
    'referer',
    'range',
    'if-range',
    'accept',
    'accept-encoding',
    'accept-language',
]);

let retryCount = 0;
let server: http.Server | null = null;

/** 访问令牌（由主进程通过 init 消息下发，收到后才启动服务器） */
let tokenBuffer: Buffer | null = null;

/** 播放缓存存储；主进程未下发 cacheDir 时为 null，缓存请求降级为纯转发 */
let cacheStore: PlayCacheStore | null = null;

// ─── 播放缓存 → 音纹检测 ───

/** 只需缓存歌曲开头这么多秒即可计算音纹；由主进程按配置同步 */
let fingerprintPrefixSeconds = DEFAULT_FINGERPRINT_SECONDS;
/** 最近开始播放的 cacheKey，采样时长变化后用于重新检测 */
let lastPlaybackCacheKey: string | null = null;
/** 采样时长变化时的前缀文件清理，拼前缀前需要等待它结束 */
let previewCleanupPromise: Promise<void> | null = null;
/** 缓存进度上报节流，避免每个 Range 请求都广播 */
const CACHE_PROGRESS_THROTTLE_MS = 200;
const lastCacheProgressAt = new Map<string, number>();
/** 已经上报过 100% 的 key，避免完整缓存被每个 Range 请求重复广播 */
const cacheProgressComplete = new Set<string>();

/** 已通知 renderer 的缓存 key；每个 key 每个生命周期只算一次 */
const fingerprintNotified = new Set<string>();
/** 已通知过「整曲样本」的缓存 key；用于缺时长时补发完整样本 */
const fingerprintFullNotified = new Set<string>();
/** 正在拼前缀文件的缓存 key，避免重复拼接 */
const fingerprintPending = new Set<string>();

const MIME_TO_EXT: Record<string, string> = {
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/aac': 'aac',
    'audio/flac': 'flac',
    'audio/x-flac': 'flac',
    'audio/ogg': 'ogg',
    'application/ogg': 'ogg',
    'audio/opus': 'opus',
    'audio/webm': 'webm',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
};

function previewExtension(contentType: string): string {
    const mime = (contentType || '').split(';')[0].trim().toLowerCase();
    return MIME_TO_EXT[mime] ?? 'bin';
}

/** 把当前条目已缓存字节数广播给播放器进度条（200ms 节流，完成时必发一次） */
function notifyCacheProgress(entry: IPlayCacheEntry): void {
    const store = cacheStore;
    if (!store) return;

    const complete = !!entry.meta.complete;
    if (complete) {
        if (cacheProgressComplete.has(entry.key)) return;
        cacheProgressComplete.add(entry.key);
    } else {
        // 坏块被丢弃/缓存回退时，允许进度重新上涨后再次上报 100%
        cacheProgressComplete.delete(entry.key);
        const now = Date.now();
        if (now - (lastCacheProgressAt.get(entry.key) ?? 0) < CACHE_PROGRESS_THROTTLE_MS) {
            return;
        }
        lastCacheProgressAt.set(entry.key, now);
    }

    const parts = parsePlayCacheKey(entry.key);
    if (!parts) return;

    postMessage({
        type: 'cache-progress',
        payload: {
            cacheKey: entry.key,
            platform: parts.platform,
            musicId: parts.id,
            quality: parts.quality,
            totalBytes: entry.meta.totalBytes,
            receivedBytes: store.getReceivedBytes(entry),
            complete,
        },
    });
}

/** 前 N 秒块齐全（N 为配置的采样时长）时拼出前缀文件并通知 renderer */
function maybeNotifyFingerprint(entry: IPlayCacheEntry): void {
    const store = cacheStore;
    if (!store || fingerprintPending.has(entry.key)) return;

    const prefixSeconds = fingerprintPrefixSeconds;
    const coverage = store.getPrefixCoverage(entry, prefixSeconds);
    if (!coverage) return;
    for (let index = 0; index <= coverage.endIndex; index++) {
        if (!store.hasPiece(entry, index)) return;
    }

    const isFull = coverage.endIndex >= store.getPieceCount(entry) - 1;
    if (fingerprintNotified.has(entry.key)) {
        // 已经通知过整曲，或当前仍只是 120 秒前缀：无需重复通知。
        // 例外：先发过部分样本，后面整曲补齐时补发一次完整样本，
        // 用于「缺时长的缓存条目」和「部分样本 fpcalc 失败」的重试。
        if (fingerprintFullNotified.has(entry.key) || !isFull) return;
    }

    fingerprintPending.add(entry.key);
    void (async () => {
        try {
            if (previewCleanupPromise) await previewCleanupPromise;
            if (prefixSeconds !== fingerprintPrefixSeconds) return;

            const previewPath = path.join(
                entry.dir,
                `preview-${prefixSeconds}.${previewExtension(entry.meta.contentType)}`,
            );
            // 覆盖范围没变时复用已有前缀文件，避免每次重播都刷新 mtime、
            // 让 fingerprint-cache.json 里的目标指纹失效重算
            let needsBuild = true;
            try {
                needsBuild = (await fsp.stat(previewPath)).size !== coverage.prefixBytes;
            } catch {
                // 文件不存在，需要生成
            }
            if (needsBuild) {
                const ok = await store.writePrefixFile(entry, coverage.endIndex, previewPath);
                if (!ok) return;
            }

            // 拼接期间采样时长配置变了：丢弃旧样本，等配置清理后重新生成
            if (prefixSeconds !== fingerprintPrefixSeconds) return;

            const parts = parsePlayCacheKey(entry.key);
            if (!parts) return;

            fingerprintNotified.add(entry.key);
            if (isFull) fingerprintFullNotified.add(entry.key);

            postMessage({
                type: 'fingerprint-ready',
                payload: {
                    cacheKey: entry.key,
                    platform: parts.platform,
                    musicId: parts.id,
                    quality: parts.quality,
                    duration: entry.meta.duration ?? 0,
                    previewPath,
                    contentType: entry.meta.contentType ?? 'application/octet-stream',
                    isFull,
                    sampleSeconds: prefixSeconds,
                },
            });
        } catch (err: any) {
            console.error(
                '[RequestForwarder Worker] Failed to build fingerprint preview:',
                err?.message ?? err,
            );
        } finally {
            fingerprintPending.delete(entry.key);
            // 配置在拼接期间变化时，用新时长再跑一次
            if (prefixSeconds !== fingerprintPrefixSeconds) {
                maybeNotifyFingerprint(entry);
            }
        }
    })();
}

/** 删除所有缓存条目的音纹前缀文件（采样时长变化时调用） */
async function clearFingerprintPreviews(): Promise<void> {
    const store = cacheStore;
    if (!store) return;
    try {
        const metas = await readCacheMetaFiles(store.getRootDir());
        await Promise.all(
            metas.map(async ({ dir }) => {
                let files: string[];
                try {
                    files = await fsp.readdir(dir);
                } catch {
                    return;
                }
                await Promise.all(
                    files
                        .filter((file) => file.startsWith('preview-'))
                        .map((file) =>
                            fsp.rm(path.join(dir, file), { force: true }).catch(() => {}),
                        ),
                );
            }),
        );
    } catch (err: any) {
        console.error(
            '[RequestForwarder Worker] Failed to clear fingerprint previews:',
            err?.message ?? err,
        );
    }
}

/** 代理 Agent（由主进程通过 IPC 动态更新） */
let httpAgent: HttpProxyAgent<string> | undefined;
let httpsAgent: HttpsProxyAgent<string> | undefined;

/** 剔除逐跳头，返回仅含端到端头的新对象（如 range/accept-encoding/content-* 均保留） */
function stripHopByHopHeaders<T extends http.IncomingHttpHeaders | http.OutgoingHttpHeaders>(
    headers: T,
): T {
    const result = {} as T;
    for (const key of Object.keys(headers)) {
        if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
            (result as Record<string, unknown>)[key] = (headers as Record<string, unknown>)[key];
        }
    }
    return result;
}

/** 常量时间校验 token，防止计时侧信道 */
function isAuthorized(token: string | null): boolean {
    if (!tokenBuffer || !token) return false;
    const candidate = Buffer.from(token);
    return (
        candidate.length === tokenBuffer.length && crypto.timingSafeEqual(candidate, tokenBuffer)
    );
}

/**
 * 规范化调用方传入的 headers：JSON 可能是任意形状（数组、嵌套对象、数字等），
 * 仅保留字符串值，数字/布尔转为字符串，其余丢弃，避免后续处理因类型不符抛错。
 */
function sanitizeHeaders(raw: unknown): Record<string, string> {
    const result: Record<string, string> = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
    for (const [key, value] of Object.entries(raw)) {
        if (typeof value === 'string') {
            result[key] = value;
        } else if (typeof value === 'number' || typeof value === 'boolean') {
            result[key] = String(value);
        }
    }
    return result;
}

/** 上游响应头：剔除逐跳头与 CORS 头（CORS 策略由本服务决定，不能被上游放开） */
function filterResponseHeaders(headers: http.IncomingHttpHeaders): http.IncomingHttpHeaders {
    const result = stripHopByHopHeaders(headers);
    for (const key of Object.keys(result)) {
        if (key.toLowerCase().startsWith('access-control-')) {
            delete result[key];
        }
    }
    return result;
}

/**
 * 跨源重定向下一跳的请求头：仅保留白名单头，Referer 收敛为 origin
 * （与浏览器默认的 strict-origin-when-cross-origin 一致，保留防盗链所需的域名、不泄露路径与查询串）
 */
function crossOriginHeaders(headers: Record<string, string>): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
        const name = key.toLowerCase();
        if (!CROSS_ORIGIN_ALLOWED_HEADERS.has(name)) continue;
        if (name === 'referer') {
            try {
                const { origin } = new URL(value);
                // data:/about: 等无真实 origin 的 Referer（origin 为 'null'）直接丢弃
                if (origin !== 'null') {
                    result[key] = `${origin}/`;
                }
            } catch {
                // 无法解析的 Referer 直接丢弃
            }
            continue;
        }
        result[key] = value;
    }
    return result;
}

/** 仅允许转发 http/https 目标 */
function isForwardableUrl(url: URL): boolean {
    return url.protocol === 'http:' || url.protocol === 'https:';
}

function respondText(res: http.ServerResponse, statusCode: number, text: string): void {
    res.writeHead(statusCode, { 'Content-Type': 'text/plain' });
    res.end(text);
}

/** 将请求以 GET 方式转发到目标服务器，并跟随上游重定向 */
function forwardRequest(
    clientRes: http.ServerResponse,
    targetUrl: URL,
    headers: Record<string, string>,
    redirectCount = 0,
): void {
    // 修正 host header
    let host = headers?.host;

    if (!host || host.includes('localhost') || host.includes('127.0.0.1')) {
        host = targetUrl.host;
    }

    const isHttps = targetUrl.protocol === 'https:';

    const requestHeaders: http.OutgoingHttpHeaders = stripHopByHopHeaders(headers || {});
    // 转发的 GET 不带请求体，调用方传入的 Content-Length 会让源站一直等待请求体
    for (const key of Object.keys(requestHeaders)) {
        if (key.toLowerCase() === 'content-length') {
            delete requestHeaders[key];
        }
    }

    const options: http.RequestOptions = {
        method: 'GET',
        headers: {
            ...requestHeaders,
            host,
        },
    };

    const agent = isHttps ? httpsAgent : httpAgent;
    if (agent) {
        options.agent = agent as unknown as http.Agent;
    }

    /** 已交由下一跳处理重定向，本跳不再写 clientRes */
    let handedOff = false;

    const followRedirect = (location: string) => {
        handedOff = true;
        clientRes.off('close', onClientClose);
        // 丢弃重定向响应体并释放本跳连接
        req.destroy();

        // 客户端已断开，无需继续跟随
        if (clientRes.destroyed) return;

        if (redirectCount >= MAX_REDIRECTS) {
            return respondText(clientRes, 502, 'Bad Gateway: Too Many Redirects');
        }
        let nextUrl: URL;
        try {
            nextUrl = new URL(location, targetUrl);
        } catch {
            return respondText(clientRes, 502, 'Bad Gateway: Invalid Redirect');
        }
        if (!isForwardableUrl(nextUrl)) {
            return respondText(clientRes, 502, 'Bad Gateway: Unsupported Redirect Protocol');
        }

        const nextHeaders =
            nextUrl.origin === targetUrl.origin ? headers : crossOriginHeaders(headers);
        forwardRequest(clientRes, nextUrl, nextHeaders, redirectCount + 1);
    };

    const onResponse = (targetRes: http.IncomingMessage) => {
        const location = targetRes.headers.location;
        if (location && REDIRECT_STATUS_CODES.has(targetRes.statusCode ?? 0)) {
            return followRedirect(location);
        }

        try {
            // 上游可能返回非法状态码（如 099）或非法响应头，writeHead 会同步抛错
            clientRes.writeHead(
                targetRes.statusCode ?? 502,
                filterResponseHeaders(targetRes.headers),
            );
        } catch (err) {
            console.error(
                '[RequestForwarder Worker] Invalid upstream response:',
                (err as Error).message,
            );
            targetRes.destroy();
            if (!clientRes.headersSent && clientRes.writable) {
                respondText(clientRes, 502, 'Bad Gateway');
            } else {
                clientRes.destroy();
            }
            return;
        }
        // pipeline 自动传播两端错误并销毁两端，避免未处理的 stream error 导致 worker 崩溃
        pipeline(targetRes, clientRes, (err) => {
            if (err) {
                console.error('[RequestForwarder Worker] Stream error:', err.message);
            }
        });
    };

    let req: http.ClientRequest;
    try {
        req = isHttps
            ? https.request(targetUrl, options, onResponse)
            : http.request(targetUrl, options, onResponse);
    } catch (err) {
        // 非法 header 名/值（如含换行）会让 http.request 同步抛错，不能让它打崩 worker
        console.error('[RequestForwarder Worker] Invalid request:', (err as Error).message);
        respondText(clientRes, 400, 'Bad Request: Invalid Request Options');
        return;
    }

    // 客户端断连（seek/切歌/缓冲中止）时中止上游请求，防止上游 socket 泄漏耗尽并发连接
    const onClientClose = () => {
        req.destroy();
    };
    clientRes.on('close', onClientClose);

    // 上游空闲超时：源站接受连接却迟迟不返回数据时回收，防止挂起连接累积
    req.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () => {
        if (handedOff) return;
        if (!clientRes.headersSent && clientRes.writable) {
            clientRes.writeHead(504, { 'Content-Type': 'text/plain' });
            clientRes.end('Gateway Timeout');
        }
        req.destroy();
    });

    // 源站返回 101 时 Node 不会触发 response/error，需显式结束客户端响应，否则客户端一直挂起
    req.on('upgrade', (_upgradeRes, socket) => {
        socket.destroy();
        if (handedOff) return;
        if (!clientRes.headersSent && clientRes.writable) {
            respondText(clientRes, 502, 'Bad Gateway');
        }
    });

    req.on('error', (error) => {
        if (handedOff) return;
        console.error('[RequestForwarder Worker] Forward error:', error.message);
        if (!clientRes.headersSent && clientRes.writable) {
            clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
            clientRes.end('Bad Gateway');
        } else if (clientRes.writable) {
            clientRes.end();
        }
    });

    req.end();
}

/** 发送消息到主进程 */
function postMessage(message: IWorkerMessage): void {
    process.parentPort?.postMessage(message);
}

// ─── 音源过期刷新 ───

/** 同一首歌刷新后的新音源；后续 Range 请求优先使用 */
const sourceOverrides = new Map<string, ISourceRefreshResult>();
/** 同一 key 的刷新去重 */
const refreshInFlight = new Map<string, Promise<ISourceRefreshResult | null>>();
/** 等待主进程返回的请求 */
const pendingRefresh = new Map<string, (source: ISourceRefreshResult | null) => void>();
/** 每个 key 的刷新冷却，避免插件被连续 Range 请求打爆 */
const lastRefreshAt = new Map<string, number>();

const REFRESH_COOLDOWN_MS = 30_000;
const REFRESH_TIMEOUT_MS = 10_000;

/**
 * 请求主进程用插件重新取源。
 * 成功返回新 URL/headers；失败或冷却中返回 null，调用方按原错误处理。
 */
function refreshSource(cacheKey: string): Promise<ISourceRefreshResult | null> {
    if (Date.now() - (lastRefreshAt.get(cacheKey) ?? 0) < REFRESH_COOLDOWN_MS) {
        return Promise.resolve(null);
    }
    const existing = refreshInFlight.get(cacheKey);
    if (existing) return existing;

    const promise = new Promise<ISourceRefreshResult | null>((resolve) => {
        const requestId = crypto.randomUUID();
        const timer = setTimeout(() => {
            pendingRefresh.delete(requestId);
            resolve(null);
        }, REFRESH_TIMEOUT_MS);
        pendingRefresh.set(requestId, (source) => {
            clearTimeout(timer);
            resolve(source);
        });
        postMessage({ type: 'refresh-source', requestId, cacheKey });
    })
        .then((source) => {
            if (source) sourceOverrides.set(cacheKey, source);
            return source;
        })
        .finally(() => {
            lastRefreshAt.set(cacheKey, Date.now());
            if (refreshInFlight.get(cacheKey) === promise) {
                refreshInFlight.delete(cacheKey);
            }
        });

    refreshInFlight.set(cacheKey, promise);
    return promise;
}

/** 启动代理服务器 */
function startServer(port: number): void {
    server = http.createServer((req, res) => {
        // 解析查询参数
        const query = new URLSearchParams(req.url?.slice(1) ?? '');

        // 鉴权先于一切其他处理，未授权请求一律 403，不暴露任何行为差异
        if (!isAuthorized(query.get(TOKEN_PARAM))) {
            return respondText(res, 403, 'Forbidden');
        }

        // 仅允许 GET 请求
        if (req.method !== 'GET') {
            return respondText(res, 405, 'Only GET requests are allowed');
        }

        const url = query.get('url');
        const headers = sanitizeHeaders(safeParse<unknown>(query.get('headers') ?? '', {}));
        const cacheKey = query.get(CACHE_KEY_PARAM);
        const rawDuration = Number(query.get(DURATION_PARAM));
        const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : undefined;

        if (!url) {
            return respondText(res, 400, 'Bad Request: Missing URL');
        }

        let targetUrl: URL;
        try {
            targetUrl = new URL(url);
        } catch {
            return respondText(res, 400, 'Bad Request: Invalid URL');
        }
        if (!isForwardableUrl(targetUrl)) {
            return respondText(res, 400, 'Bad Request: Unsupported Protocol');
        }

        if (cacheKey && cacheStore) {
            // 缓存路径只转发插件 headers + 浏览器 UA，避免把发往本地代理的
            // Referer/Origin/Cookie 带给源站（与带 headers 的直连行为不一致）
            const cacheHeaders: Record<string, string> = { ...headers };
            const hasUserAgent = Object.keys(cacheHeaders).some(
                (key) => key.toLowerCase() === 'user-agent',
            );
            const browserUserAgent = req.headers['user-agent'];
            if (!hasUserAgent && browserUserAgent) {
                cacheHeaders['user-agent'] = browserUserAgent;
            }

            handleCachedRequest(req, res, targetUrl, cacheHeaders, cacheKey, {
                store: cacheStore,
                httpAgent,
                httpsAgent,
                duration,
                resolveSource: refreshSource,
                getSourceOverride: (key) => sourceOverrides.get(key),
                onEntryUpdated: (entry) => {
                    notifyCacheProgress(entry);
                    maybeNotifyFingerprint(entry);
                },
            }).catch((err) => {
                console.error('[RequestForwarder Worker] Cache proxy error:', err?.message ?? err);
                if (!res.headersSent && res.writable) {
                    respondText(res, 502, 'Bad Gateway');
                } else if (!res.destroyed) {
                    res.destroy();
                }
            });
            return;
        }

        forwardRequest(res, targetUrl, {
            ...((req.headers as Record<string, string>) || {}),
            ...(headers || {}),
        });
    });

    // 仅监听本地回环地址，防止外部访问
    server.listen(port, '127.0.0.1', () => {
        console.log(`[RequestForwarder Worker] Proxy server running on http://127.0.0.1:${port}`);
        postMessage({ type: 'ready', port });
    });

    server.on('error', (err: NodeJS.ErrnoException) => {
        // EADDRINUSE：端口被占用；EACCES：端口落在 Windows 保留段（Hyper-V/WinNAT）
        // 或被安全软件拦截。两种情况都顺延尝试下一个端口。
        const retriable = err.code === 'EADDRINUSE' || err.code === 'EACCES';
        if (retriable && retryCount < MAX_PORT_RETRIES) {
            retryCount++;
            const nextPort = port + 1;
            console.log(
                `[RequestForwarder Worker] Port ${port} unavailable (${err.code}), trying ${nextPort} (attempt ${retryCount}/${MAX_PORT_RETRIES})`,
            );
            startServer(nextPort);
        } else {
            const errorMsg = retriable
                ? `No available port in ${DEFAULT_PORT}-${port} (${err.code})`
                : err.message;
            console.error('[RequestForwarder Worker] Failed to start server:', errorMsg);
            postMessage({ type: 'error', error: errorMsg });
        }
    });
}

// 监听主进程消息
process.parentPort?.on('message', (e: Electron.MessageEvent) => {
    const data = e.data as IMainMessage;
    switch (data?.type) {
        case 'init': {
            // token 下发后才开始监听，保证服务器从第一个请求起就处于鉴权状态
            if (!tokenBuffer && data.token) {
                tokenBuffer = Buffer.from(data.token);
                fingerprintPrefixSeconds = normalizeFingerprintSeconds(data.fingerprintSeconds);
                if (data.cacheDir) {
                    cacheStore = new PlayCacheStore(data.cacheDir);
                    void cacheStore.init().catch((err) => {
                        console.error(
                            '[RequestForwarder Worker] Failed to init cache store:',
                            err?.message ?? err,
                        );
                    });
                }
                startServer(DEFAULT_PORT);
            }
            break;
        }
        case 'clear-cache': {
            sourceOverrides.clear();
            lastRefreshAt.clear();
            fingerprintNotified.clear();
            fingerprintFullNotified.clear();
            fingerprintPending.clear();
            lastCacheProgressAt.clear();
            cacheProgressComplete.clear();
            lastPlaybackCacheKey = null;
            void cacheStore?.clear().catch((err) => {
                console.error(
                    '[RequestForwarder Worker] Failed to clear cache:',
                    err?.message ?? err,
                );
            });
            break;
        }
        case 'refresh-source-result': {
            const resolve = pendingRefresh.get(data.requestId);
            if (resolve) {
                pendingRefresh.delete(data.requestId);
                resolve(data.source ?? null);
            }
            break;
        }
        case 'delete-cache': {
            void (async () => {
                let deleted = 0;
                for (const key of data.cacheKeys) {
                    try {
                        if (!cacheStore) continue;
                        await cacheStore.delete(key);
                        sourceOverrides.delete(key);
                        lastRefreshAt.delete(key);
                        fingerprintNotified.delete(key);
                        fingerprintFullNotified.delete(key);
                        fingerprintPending.delete(key);
                        lastCacheProgressAt.delete(key);
                        cacheProgressComplete.delete(key);
                        if (lastPlaybackCacheKey === key) lastPlaybackCacheKey = null;
                        deleted += 1;
                    } catch (err: any) {
                        console.error(
                            '[RequestForwarder Worker] Failed to delete cache:',
                            key,
                            err?.message ?? err,
                        );
                    }
                }
                postMessage({ type: 'delete-cache-result', requestId: data.requestId, deleted });
            })();
            break;
        }
        case 'playback-started': {
            // 用户重新播放：清掉结果通知标记，若缓存已满足样本条件立即重新检测；
            // 同时强制重发一次缓存进度，保证进度条在换歌/重播后能拿到当前值。
            lastPlaybackCacheKey = data.cacheKey;
            fingerprintNotified.delete(data.cacheKey);
            fingerprintFullNotified.delete(data.cacheKey);
            cacheProgressComplete.delete(data.cacheKey);
            lastCacheProgressAt.delete(data.cacheKey);
            void cacheStore
                ?.get(data.cacheKey)
                .then((entry) => {
                    if (!entry) return;
                    notifyCacheProgress(entry);
                    maybeNotifyFingerprint(entry);
                })
                .catch(() => {
                    // 条目不存在/已清理时不需要重试
                });
            break;
        }
        case 'update-duration': {
            // 插件元数据 duration 常为 null，播放器读到真实时长后回写。
            // 时长变化会影响采样前缀范围，需要清掉通知标记重新计算。
            void (async () => {
                const store = cacheStore;
                if (!store) return;
                const entry = await store.get(data.cacheKey);
                if (!entry) return;
                const changed = entry.meta.duration !== data.duration;
                await store.setDuration(entry, data.duration);
                if (!changed) return;

                fingerprintNotified.delete(entry.key);
                fingerprintFullNotified.delete(entry.key);
                maybeNotifyFingerprint(entry);
            })().catch((err) => {
                console.error(
                    '[RequestForwarder Worker] Failed to update cache duration:',
                    err?.message ?? err,
                );
            });
            break;
        }
        case 'set-fingerprint-seconds': {
            const next = normalizeFingerprintSeconds(data.seconds);
            if (next === fingerprintPrefixSeconds) break;
            fingerprintPrefixSeconds = next;

            // 旧前缀文件按旧时长生成，全部丢弃；通知标记也清空，
            // 若当前有播放中的歌曲，清理完后立即用新时长重新检测。
            fingerprintNotified.clear();
            fingerprintFullNotified.clear();
            const cleanup = clearFingerprintPreviews();
            previewCleanupPromise = cleanup;
            void cleanup
                .finally(async () => {
                    if (previewCleanupPromise === cleanup) previewCleanupPromise = null;
                    const store = cacheStore;
                    if (!store || !lastPlaybackCacheKey) return;
                    const entry = await store.get(lastPlaybackCacheKey);
                    if (!entry) return;
                    notifyCacheProgress(entry);
                    maybeNotifyFingerprint(entry);
                })
                .catch(() => {
                    // 清理/重检失败时等下一次播放或配置变更再试
                });
            break;
        }
        case 'shutdown': {
            console.log('[RequestForwarder Worker] Received shutdown signal');
            server?.close(() => {
                process.exit(0);
            });
            setTimeout(() => process.exit(0), 3000);
            break;
        }
        case 'update-proxy': {
            if (data.proxyUrl) {
                httpAgent = new HttpProxyAgent(data.proxyUrl);
                httpsAgent = new HttpsProxyAgent(data.proxyUrl);
                console.log('[RequestForwarder Worker] Proxy updated');
            } else {
                httpAgent = undefined;
                httpsAgent = undefined;
                console.log('[RequestForwarder Worker] Proxy cleared, using direct connection');
            }
            break;
        }
    }
});
