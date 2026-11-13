/**
 * requestForwarder — 代理公共工具
 *
 * 从 worker 中抽出的纯函数：逐跳头处理、CORS 头过滤、重定向头收敛等。
 * 供纯转发路径与缓存代理路径共用，避免两套逻辑漂移。
 */
import type http from 'http';

export const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
export const MAX_REDIRECTS = 10;

/**
 * 逐跳（hop-by-hop）头：仅描述「单段连接」，由代理这一跳消费，
 * 不能原样转发到另一段连接（RFC 7230 §6.1）。
 */
export const HOP_BY_HOP_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
]);

/**
 * 跨源重定向时仅转发的请求头：CDN 防盗链依赖的 UA/Referer 与分段请求所需头。
 * 其余（Authorization/Cookie/X-Api-Key 等插件凭据）一律不带给重定向目标，host 按新目标重算。
 */
export const CROSS_ORIGIN_ALLOWED_HEADERS = new Set([
    'user-agent',
    'referer',
    'range',
    'if-range',
    'accept',
    'accept-encoding',
    'accept-language',
]);

/** 剔除逐跳头，返回仅含端到端头的新对象（如 range/accept-encoding/content-* 均保留） */
export function stripHopByHopHeaders<T extends http.IncomingHttpHeaders | http.OutgoingHttpHeaders>(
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

/**
 * 规范化调用方传入的 headers：JSON 可能是任意形状（数组、嵌套对象、数字等），
 * 仅保留字符串值，数字/布尔转为字符串，其余丢弃。
 */
export function sanitizeHeaders(raw: unknown): Record<string, string> {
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
export function filterResponseHeaders(headers: http.IncomingHttpHeaders): http.IncomingHttpHeaders {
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
 * （与浏览器默认的 strict-origin-when-cross-origin 一致）。
 */
export function crossOriginHeaders(headers: Record<string, string>): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
        const name = key.toLowerCase();
        if (!CROSS_ORIGIN_ALLOWED_HEADERS.has(name)) continue;
        if (name === 'referer') {
            try {
                const { origin } = new URL(value);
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
export function isForwardableUrl(url: URL): boolean {
    return url.protocol === 'http:' || url.protocol === 'https:';
}

export function respondText(res: http.ServerResponse, statusCode: number, text: string): void {
    res.writeHead(statusCode, { 'Content-Type': 'text/plain' });
    res.end(text);
}
