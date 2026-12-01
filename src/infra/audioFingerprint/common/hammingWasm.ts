/**
 * Hamming 相似度 WASM 加速（WebAssembly SIMD）
 *
 * 指纹两两比较是去重里唯一的纯计算热路径：每对最多 948 项 × 32 位
 * popcount。wasm 一次处理 4 项，实测比 JS SWAR 快约 3.6 倍。
 *
 * 二进制由同目录 hamming.wat 编译后内联（629 字节，base64 见下），
 * 修改 WAT 后执行：node scripts/build-hamming-wasm.mjs
 *
 * 兼容性：运行时用 WebAssembly.validate 探测。以下情况自动回退到
 * 等价 JS 实现，功能不降级，只是慢几倍：
 *   - CPU 不支持 SSE4.1（2011 年前的 x86）或 NEON（ARM）
 *   - 运行环境禁用了 WebAssembly
 *   - 任何编译/实例化异常
 */

/** hamming.wat 编译产物，由 scripts/build-hamming-wasm.mjs 生成 */
const WASM_BASE64 =
    'AGFzbQEAAAABEwNgAX8Bf2ABewF/YAR/f39/AX8CEQEDZW52Bm1lbW9yeQIBAYAgAwUEAAECAgcfAg1oYW1taW5nU2NhbGFyAAILaGFtbWluZ1NpbWQAAwqaBARHACAAIABBAXZB1arVqgVxayEAIABBs+bMmQNxIABBAnZBs+bMmQNxaiEAIAAgAEEEdmpBj568+ABxIQAgAEGBgoQIbEEYdgs5AQF7IAD9DAEBAQEBAQEBAQEBAQEBAQH9tQFBGP2tASEBIAH9GwAgAf0bAWogAf0bAiAB/RsDamoLRQEDfwJAA0AgBCACTw0BIAAgBEECdGooAgAgASAEQQJ0aigCAHMhBiAFIAYQAGohBSAFIANLDQEgBEEBaiEEDAALCyAFC88CAwJ/AnsBf/0MAAAAAAAAAAAAAAAAAAAAACEGQQQhCAJAAkADQCAEQQRqIAJLDQEgACAEQQJ0av0AAAAgASAEQQJ0av0AAAD9USEHIAcgB0EB/a0B/QxVVVVVVVVVVVVVVVVVVVVV/U79sQEhByAH/QwzMzMzMzMzMzMzMzMzMzMz/U4gB0EC/a0B/QwzMzMzMzMzMzMzMzMzMzMz/U79rgEhByAHIAdBBP2tAf2uAf0MDw8PDw8PDw8PDw8PDw8PD/1OIQcgBiAH/a4BIQYgBEEEaiEEIAhBAWshCCAIRQRAIAUgBhABaiEF/QwAAAAAAAAAAAAAAAAAAAAAIQZBBCEIIAUgA0sNAwsMAAsLIAUgBhABaiEFAkADQCAEIAJPDQEgBSAAIARBAnRqKAIAIAEgBEECdGooAgBzEABqIQUgBEEBaiEEDAALCwsgBQs=';

/** wasm 导出 */
interface IHammingWasm {
    hammingScalar(a: number, b: number, n: number, allowed: number): number;
    hammingSimd(a: number, b: number, n: number, allowed: number): number;
}

/**
 * 把指纹平铺进连续内存，按索引两两比较。
 * 优先用 wasm SIMD；不可用时退回 JS 实现。
 */
export interface IFingerprintMatcher {
    readonly count: number;
    compare(i: number, j: number, minSimilarity: number): number;
}

let modulePromise: Promise<WebAssembly.Module | null> | null = null;

function base64ToBytes(base64Text: string): Uint8Array<ArrayBuffer> {
    const binary = atob(base64Text);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

function loadModule(): Promise<WebAssembly.Module | null> {
    if (!modulePromise) {
        modulePromise = (async () => {
            try {
                if (typeof WebAssembly === 'undefined' || typeof atob !== 'function') return null;
                const bytes = base64ToBytes(WASM_BASE64);
                // 不支持 SIMD 的 CPU 会在这里返回 false，随后走 JS 兜底
                if (!WebAssembly.validate(bytes)) return null;
                return await WebAssembly.compile(bytes);
            } catch {
                return null;
            }
        })();
    }
    return modulePromise;
}

function similarityFromMismatch(totalBits: number, mismatched: number): number {
    return (totalBits - mismatched) / totalBits;
}

/** 纯 JS 兜底：逻辑与 common/fingerprint.ts 的 hammingSimilarity 一致 */
class JsPoolMatcher implements IFingerprintMatcher {
    constructor(
        private readonly pool: Int32Array,
        private readonly offsets: Int32Array,
        private readonly lengths: Int32Array,
    ) {}

    get count(): number {
        return this.lengths.length;
    }

    compare(i: number, j: number, minSimilarity: number): number {
        const n = Math.min(this.lengths[i], this.lengths[j]);
        if (n === 0) return 0;
        const total = n * 32;
        const allowed = Math.floor((1 - minSimilarity) * total);
        const a = this.offsets[i];
        const b = this.offsets[j];
        let mismatched = 0;
        for (let k = 0; k < n; k++) {
            let x = (this.pool[a + k] ^ this.pool[b + k]) >>> 0;
            x = x - ((x >>> 1) & 0x55555555);
            x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
            mismatched += (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
            if (mismatched > allowed) return similarityFromMismatch(total, mismatched);
        }
        return similarityFromMismatch(total, mismatched);
    }
}

class WasmPoolMatcher implements IFingerprintMatcher {
    constructor(
        private readonly compareFn: IHammingWasm['hammingSimd'],
        private readonly offsets: Int32Array,
        private readonly lengths: Int32Array,
    ) {}

    get count(): number {
        return this.lengths.length;
    }

    compare(i: number, j: number, minSimilarity: number): number {
        const n = Math.min(this.lengths[i], this.lengths[j]);
        if (n === 0) return 0;
        const total = n * 32;
        const allowed = Math.floor((1 - minSimilarity) * total);
        // offsets 是「指纹项下标」，wasm 需要字节偏移
        const mismatched = this.compareFn(this.offsets[i] * 4, this.offsets[j] * 4, n, allowed);
        return similarityFromMismatch(total, mismatched);
    }
}

/**
 * 构建一次扫描的比对器：所有指纹只拷贝进连续内存一次，
 * 之后每对比较都只传偏移量，不再搬运数组。
 */
export async function buildFingerprintMatcher(
    fingerprints: number[][],
): Promise<IFingerprintMatcher> {
    const count = fingerprints.length;
    const offsets = new Int32Array(count);
    const lengths = new Int32Array(count);
    let total = 0;
    for (let i = 0; i < count; i++) {
        offsets[i] = total;
        lengths[i] = fingerprints[i].length;
        total += fingerprints[i].length;
    }

    const pool = new Int32Array(total);
    for (let i = 0; i < count; i++) {
        // number -> int32 的截断对按位异或无影响（fpcalc 输出是 uint32）
        pool.set(fingerprints[i], offsets[i]);
    }

    const fallback = new JsPoolMatcher(pool, offsets, lengths);
    try {
        const module = await loadModule();
        if (!module) return fallback;
        const pages = Math.max(1, Math.ceil(pool.byteLength / 65536));
        // 每个 matcher 独占一份内存，避免并发构建互相覆盖
        const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
        const instance = await WebAssembly.instantiate(module, { env: { memory } });
        new Int32Array(memory.buffer, 0, pool.length).set(pool);
        return new WasmPoolMatcher(
            (instance.exports as unknown as IHammingWasm).hammingSimd,
            offsets,
            lengths,
        );
    } catch {
        return fallback;
    }
}
