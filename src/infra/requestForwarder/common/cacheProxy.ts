/**
 * requestForwarder — 播放缓存代理
 *
 * 把「流式播放」变成「本地缓存代理」：
 * - 客户端 Range 请求先查块缓存，命中直接读盘
 * - 缺失块按 Range 回源，边写块边回给客户端
 * - 播放、下载、指纹等所有客户端共享同一份字节
 *
 * 关键约束：
 * - 只缓存支持 Range 的直链音频；不支持 Range 的源降级透传
 * - 块写入前校验长度，读取时校验长度，坏块回源重下
 * - 客户端断开时停止继续拉块，已落盘块保留
 */
import http from 'http';
import https from 'https';
import { pipeline } from 'stream';
import type { IPlayCacheEntry, PlayCacheStore } from './cacheStore';
import {
    MAX_REDIRECTS,
    REDIRECT_STATUS_CODES,
    crossOriginHeaders,
    filterResponseHeaders,
    isForwardableUrl,
    stripHopByHopHeaders,
} from './proxyUtils';

const UPSTREAM_IDLE_TIMEOUT_MS = 30_000;
/** 单块回源允许的最大读取量：块大小 + 1 字节用于检测超长 */
const PIECE_OVERFLOW_ALLOWANCE = 1;
/** 触发音源刷新的鉴权失败状态 */
const AUTH_FAILURE_STATUS = new Set([401, 403, 410]);

/** 同一 cacheKey + 块索引的并发回源去重 */
const inFlightPieces = new Map<string, Promise<Buffer>>();

/** 按 cacheKey 串行化「探测 + 建条目 + 写第一块」，避免并发请求重复 probe */
const keyLocks = new Map<string, Promise<void>>();

async function withCacheKeyLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = keyLocks.get(key) ?? Promise.resolve();
    const run = previous.catch((): undefined => undefined).then(() => task());
    const tracked = run.then(
        (): undefined => undefined,
        (): undefined => undefined,
    );
    keyLocks.set(key, tracked);
    try {
        return await run;
    } finally {
        if (keyLocks.get(key) === tracked) {
            keyLocks.delete(key);
        }
    }
}

export interface ICacheProxyOptions {
    store: PlayCacheStore;
    httpAgent?: http.Agent;
    httpsAgent?: http.Agent;
    /** 歌曲元数据时长（秒），用于计算前 120 秒前缀 */
    duration?: number;
    /** 回源鉴权失败时，请求主进程用插件重新取源 */
    resolveSource?: (
        cacheKey: string,
    ) => Promise<{ url: string; headers?: Record<string, string> } | null>;
    /** 获取 worker 内存中的新音源覆盖（刷新成功后设置） */
    getSourceOverride?: (
        cacheKey: string,
    ) => { url: string; headers?: Record<string, string> } | undefined;
    /**
     * 缓存条目创建或有新块落盘后触发（不 await，不能阻塞播放）。
     * worker 用它检查前 120 秒是否已齐并生成音纹前缀文件。
     */
    onEntryUpdated?: (entry: IPlayCacheEntry) => void;
}

interface IUpstreamResponse {
    statusCode: number;
    headers: http.IncomingHttpHeaders;
    stream: http.IncomingMessage;
    finalUrl: URL;
}

interface IContentRange {
    start: number;
    end: number;
    total: number;
}

interface IClientRange {
    start: number;
    end: number;
    /** 客户端是否显式携带 Range 头（决定返回 206 还是 200） */
    partial: boolean;
}

/**
 * 打开上游请求并跟随重定向。
 * 缓存路径强制 Accept-Encoding: identity，避免压缩流破坏字节 Range 语义。
 */
function openUpstream(
    targetUrl: URL,
    headers: Record<string, string>,
    extraHeaders: Record<string, string>,
    options: ICacheProxyOptions,
    redirectCount = 0,
): Promise<IUpstreamResponse> {
    return new Promise((resolve, reject) => {
        let host = headers?.host;
        if (!host || host.includes('localhost') || host.includes('127.0.0.1')) {
            host = targetUrl.host;
        }

        const requestHeaders: http.OutgoingHttpHeaders = stripHopByHopHeaders(headers || {});
        for (const key of Object.keys(requestHeaders)) {
            const lower = key.toLowerCase();
            // GET 无请求体；压缩会破坏 Range；range 由 extraHeaders 统一覆盖；
            // if-range 属于客户端旧请求的校验条件，不能带到新的块请求上
            if (
                lower === 'content-length' ||
                lower === 'accept-encoding' ||
                lower === 'range' ||
                lower === 'if-range'
            ) {
                delete requestHeaders[key];
            }
        }
        requestHeaders.host = host;
        requestHeaders['accept-encoding'] = 'identity';
        for (const [key, value] of Object.entries(extraHeaders)) {
            requestHeaders[key.toLowerCase()] = value;
        }

        const isHttps = targetUrl.protocol === 'https:';
        const requestOptions: http.RequestOptions = {
            method: 'GET',
            headers: requestHeaders,
        };
        const agent = isHttps ? options.httpsAgent : options.httpAgent;
        if (agent) {
            requestOptions.agent = agent as unknown as http.Agent;
        }

        let req: http.ClientRequest;
        try {
            req = isHttps
                ? https.request(targetUrl, requestOptions)
                : http.request(targetUrl, requestOptions);
        } catch (e) {
            reject(e);
            return;
        }

        req.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () => {
            req.destroy(new Error('upstream idle timeout'));
        });

        req.on('error', reject);
        req.on('response', (upstreamRes) => {
            const location = upstreamRes.headers.location;
            if (location && REDIRECT_STATUS_CODES.has(upstreamRes.statusCode ?? 0)) {
                upstreamRes.destroy();
                if (redirectCount >= MAX_REDIRECTS) {
                    reject(new Error('too many redirects'));
                    return;
                }
                let nextUrl: URL;
                try {
                    nextUrl = new URL(location, targetUrl);
                } catch {
                    reject(new Error('invalid redirect'));
                    return;
                }
                if (!isForwardableUrl(nextUrl)) {
                    reject(new Error('unsupported redirect protocol'));
                    return;
                }
                const nextHeaders =
                    nextUrl.origin === targetUrl.origin ? headers : crossOriginHeaders(headers);
                openUpstream(nextUrl, nextHeaders, extraHeaders, options, redirectCount + 1).then(
                    resolve,
                    reject,
                );
                return;
            }
            resolve({
                statusCode: upstreamRes.statusCode ?? 502,
                headers: upstreamRes.headers,
                stream: upstreamRes,
                finalUrl: targetUrl,
            });
        });

        req.end();
    });
}

/**
 * 回源；鉴权失败时触发一次音源刷新并重试。
 * 刷新结果由 worker 保存在内存 override，后续请求会直接使用新 URL。
 */
async function openUpstreamWithRefresh(
    targetUrl: URL,
    headers: Record<string, string>,
    extraHeaders: Record<string, string>,
    options: ICacheProxyOptions,
    cacheKey: string,
): Promise<IUpstreamResponse> {
    const response = await openUpstream(targetUrl, headers, extraHeaders, options);
    if (!AUTH_FAILURE_STATUS.has(response.statusCode) || !options.resolveSource) {
        return response;
    }

    response.stream.destroy();
    const refreshed = await options.resolveSource(cacheKey);
    if (!refreshed?.url) return response;

    let nextUrl: URL;
    try {
        nextUrl = new URL(refreshed.url);
    } catch {
        return response;
    }
    if (!isForwardableUrl(nextUrl)) return response;

    return openUpstream(nextUrl, refreshed.headers ?? headers, extraHeaders, options);
}

/** 收集整个响应体，超过 maxBytes 立即中止 */
function collectStream(stream: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;

        const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            stream.off('data', onData);
            stream.off('end', onEnd);
            stream.off('error', onError);
            stream.off('aborted', onAborted);
            fn();
        };
        const onData = (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
                stream.destroy();
                finish(() => reject(new Error('upstream response too large')));
                return;
            }
            chunks.push(chunk);
        };
        const onEnd = () => finish(() => resolve(Buffer.concat(chunks, size)));
        const onError = (e: Error) => finish(() => reject(e));
        const onAborted = () => finish(() => reject(new Error('upstream aborted')));

        stream.on('data', onData);
        stream.on('end', onEnd);
        stream.on('error', onError);
        stream.on('aborted', onAborted);
    });
}

function parseContentRange(header: string | undefined): IContentRange | null {
    if (!header) return null;
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
    if (!match) return null;
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = Number(match[3]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(total)) return null;
    if (start < 0 || end < start || total <= end) return null;
    return { start, end, total };
}

/** 解析客户端 Range；只支持单段，解析失败返回 null（调用方回 416） */
function parseClientRange(header: string | undefined, total: number): IClientRange | null {
    if (!header) {
        return { start: 0, end: total - 1, partial: false };
    }
    const match = /^bytes=(\d+)-(\d*)$/i.exec(header.trim());
    if (!match) return null;

    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : total - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    if (start < 0 || start >= total || end < start) return null;

    return { start, end: Math.min(end, total - 1), partial: true };
}

/** 探测请求的起始块：客户端无 Range 时从 0 开始 */
function getProbeStart(rangeHeader: string | undefined, pieceSize: number): number {
    if (!rangeHeader) return 0;
    const match = /^bytes=(\d+)-/i.exec(rangeHeader.trim());
    if (!match) return 0;
    return Math.floor(Number(match[1]) / pieceSize) * pieceSize;
}

/** 当前请求应使用的音源：优先 worker 刷新后的 override */
function resolveSourceContext(
    cacheKey: string,
    targetUrl: URL,
    headers: Record<string, string>,
    options: ICacheProxyOptions,
): { url: URL; headers: Record<string, string> } {
    const override = options.getSourceOverride?.(cacheKey);
    if (!override?.url) return { url: targetUrl, headers };
    try {
        return { url: new URL(override.url), headers: override.headers ?? headers };
    } catch {
        return { url: targetUrl, headers };
    }
}

async function writeChunk(res: http.ServerResponse, chunk: Buffer): Promise<void> {
    if (res.destroyed || res.writableEnded) {
        throw new Error('client closed');
    }
    await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            res.off('drain', onDrain);
            res.off('close', onClose);
            res.off('error', onError);
            fn();
        };
        const onDrain = () => finish(resolve);
        const onClose = () => finish(() => reject(new Error('client closed')));
        const onError = (e: Error) => finish(() => reject(e));

        res.once('drain', onDrain);
        res.once('close', onClose);
        res.once('error', onError);
        if (res.write(chunk)) {
            finish(resolve);
        }
    });
}

async function pipeToClient(
    upstream: IUpstreamResponse,
    clientRes: http.ServerResponse,
): Promise<void> {
    clientRes.writeHead(upstream.statusCode, filterResponseHeaders(upstream.headers));
    await new Promise<void>((resolve) => {
        pipeline(upstream.stream, clientRes, () => resolve());
    });
}

type ProbeResult =
    | {
          kind: 'cache';
          totalBytes: number;
          contentType: string;
          etag?: string;
          lastModified?: string;
          pieceIndex: number;
          data: Buffer;
      }
    | { kind: 'passthrough'; response: IUpstreamResponse };

async function probeUpstream(
    targetUrl: URL,
    headers: Record<string, string>,
    start: number,
    options: ICacheProxyOptions,
    cacheKey: string,
): Promise<ProbeResult> {
    const pieceSize = options.store.getPieceSize();
    const alignedStart = Math.floor(start / pieceSize) * pieceSize;
    const alignedEnd = alignedStart + pieceSize - 1;

    const response = await openUpstreamWithRefresh(
        targetUrl,
        headers,
        { Range: `bytes=${alignedStart}-${alignedEnd}` },
        options,
        cacheKey,
    );

    if (response.statusCode !== 206) {
        return { kind: 'passthrough', response };
    }

    const contentRange = parseContentRange(response.headers['content-range']);
    if (
        !contentRange ||
        contentRange.start !== alignedStart ||
        contentRange.total <= 0 ||
        contentRange.end < contentRange.start
    ) {
        response.stream.destroy();
        throw new Error('unsupported upstream content-range');
    }

    const expectedLength = contentRange.end - contentRange.start + 1;
    const data = await collectStream(response.stream, expectedLength + PIECE_OVERFLOW_ALLOWANCE);
    if (data.length !== expectedLength) {
        throw new Error(
            `upstream piece length mismatch: got ${data.length}, expected ${expectedLength}`,
        );
    }

    const contentType = String(response.headers['content-type'] ?? 'application/octet-stream');
    return {
        kind: 'cache',
        totalBytes: contentRange.total,
        contentType,
        etag: response.headers.etag ? String(response.headers.etag) : undefined,
        lastModified: response.headers['last-modified']
            ? String(response.headers['last-modified'])
            : undefined,
        pieceIndex: alignedStart / pieceSize,
        data,
    };
}

async function fetchPiece(
    entry: IPlayCacheEntry,
    index: number,
    targetUrl: URL,
    headers: Record<string, string>,
    options: ICacheProxyOptions,
    cacheKey: string,
): Promise<Buffer> {
    const store = options.store;
    const start = store.getPieceStart(entry, index);
    const end = store.getPieceEnd(entry, index);
    const expectedLength = end - start + 1;

    // 刷新成功后后续块直接使用新音源，避免每个块都撞一次 403
    const override = options.getSourceOverride?.(cacheKey);
    let sourceUrl = targetUrl;
    if (override?.url) {
        try {
            sourceUrl = new URL(override.url);
        } catch {
            sourceUrl = targetUrl;
        }
    }
    const sourceHeaders = override?.headers ?? headers;

    const response = await openUpstreamWithRefresh(
        sourceUrl,
        sourceHeaders,
        { Range: `bytes=${start}-${end}` },
        options,
        cacheKey,
    );
    if (response.statusCode !== 206) {
        response.stream.destroy();
        throw new Error(`upstream does not support range (status ${response.statusCode})`);
    }

    const contentRange = parseContentRange(response.headers['content-range']);
    if (
        !contentRange ||
        contentRange.start !== start ||
        contentRange.end !== end ||
        contentRange.total !== entry.meta.totalBytes
    ) {
        response.stream.destroy();
        // 源内容长度/范围变化：整份作废，避免新旧块混拼
        await store.delete(entry.key);
        throw new Error('upstream content changed');
    }

    const data = await collectStream(response.stream, expectedLength + PIECE_OVERFLOW_ALLOWANCE);
    if (data.length !== expectedLength) {
        throw new Error(
            `upstream piece length mismatch: got ${data.length}, expected ${expectedLength}`,
        );
    }

    await store.writePiece(entry, index, data);
    options.onEntryUpdated?.(entry);
    return data;
}

/** 同一块并发请求共享一次回源，避免切歌/多窗口重复拉流 */
function fetchPieceDedup(
    entry: IPlayCacheEntry,
    index: number,
    targetUrl: URL,
    headers: Record<string, string>,
    options: ICacheProxyOptions,
    cacheKey: string,
): Promise<Buffer> {
    const inflightKey = `${cacheKey}\u0001${index}`;
    const existing = inFlightPieces.get(inflightKey);
    if (existing) return existing;

    const promise = fetchPiece(entry, index, targetUrl, headers, options, cacheKey).finally(() => {
        if (inFlightPieces.get(inflightKey) === promise) {
            inFlightPieces.delete(inflightKey);
        }
    });
    inFlightPieces.set(inflightKey, promise);
    return promise;
}

/**
 * 处理一个带 cacheKey 的播放/下载请求。
 * 失败时尽量回 502；已经开始写响应则直接断开，让客户端重试。
 */
export async function handleCachedRequest(
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
    targetUrl: URL,
    headers: Record<string, string>,
    cacheKey: string,
    options: ICacheProxyOptions,
): Promise<void> {
    const store = options.store;

    const resolveSource = () => resolveSourceContext(cacheKey, targetUrl, headers, options);

    let entry = await store.get(cacheKey);

    if (!entry) {
        const probeStart = getProbeStart(clientReq.headers.range, store.getPieceSize());
        const ensured = await withCacheKeyLock(cacheKey, async () => {
            // 等锁期间可能已被前一个请求创建
            const existing = await store.get(cacheKey);
            if (existing) {
                return { kind: 'entry' as const, entry: existing };
            }

            // 等待期间音源可能已刷新，锁内重新取一次
            const source = resolveSource();
            const probe = await probeUpstream(
                source.url,
                source.headers,
                probeStart,
                options,
                cacheKey,
            );
            if (probe.kind === 'passthrough') {
                return { kind: 'passthrough' as const, response: probe.response };
            }

            const created = await store.create(cacheKey, {
                totalBytes: probe.totalBytes,
                contentType: probe.contentType,
                etag: probe.etag,
                lastModified: probe.lastModified,
                duration: options.duration,
            });
            await store.writePiece(created, probe.pieceIndex, probe.data);
            return { kind: 'entry' as const, entry: created };
        });

        if (ensured.kind === 'passthrough') {
            await pipeToClient(ensured.response, clientRes);
            return;
        }
        entry = ensured.entry;
    }

    if (!entry) {
        throw new Error('cache entry missing after probe');
    }

    // 旧条目可能没有时长；播放/下载再次经过时补上，供音纹前缀计算
    if (options.duration && entry.meta.duration !== options.duration) {
        void store.setDuration(entry, options.duration);
    }
    options.onEntryUpdated?.(entry);

    // 后续块使用当前最新的音源（可能刚从 override 刷新）
    const source = resolveSource();
    store.markAccess(entry);

    const total = entry.meta.totalBytes;
    const range = parseClientRange(clientReq.headers.range, total);
    if (!range) {
        clientRes.writeHead(416, {
            'Content-Range': `bytes */${total}`,
            'Cache-Control': 'no-store',
        });
        clientRes.end();
        return;
    }

    const responseHeaders: http.OutgoingHttpHeaders = {
        'Content-Type': entry.meta.contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'Content-Length': range.end - range.start + 1,
    };
    if (range.partial) {
        responseHeaders['Content-Range'] = `bytes ${range.start}-${range.end}/${total}`;
        clientRes.writeHead(206, responseHeaders);
    } else {
        clientRes.writeHead(200, responseHeaders);
    }

    const { from, to } = store.getPieceIndexRange(entry, range.start, range.end);
    for (let index = from; index <= to; index++) {
        if (clientRes.destroyed || clientRes.writableEnded) return;

        let data = await store.readPiece(entry, index);
        if (!data) {
            data = await fetchPieceDedup(
                entry,
                index,
                source.url,
                source.headers,
                options,
                cacheKey,
            );
        }

        const pieceStart = store.getPieceStart(entry, index);
        const sliceStart = Math.max(range.start, pieceStart) - pieceStart;
        const sliceEnd = Math.min(range.end, pieceStart + data.length - 1) - pieceStart;
        await writeChunk(clientRes, data.subarray(sliceStart, sliceEnd + 1));
    }

    clientRes.end();
}
