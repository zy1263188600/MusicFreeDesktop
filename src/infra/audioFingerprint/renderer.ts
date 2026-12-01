/**
 * audioFingerprint — Renderer 层
 *
 * 职责：封装 Preload Bridge，提供类型安全的 API。
 */
import { CONTEXT_BRIDGE_KEY } from './common/constant';

type CalcResult =
    | { status: 'success'; fingerprint: number[]; duration: number; cached: boolean }
    | { status: 'error'; message: string };

// ─── Preload Bridge ───

type PreflightResult = {
    hits: Array<{ path: string; fingerprint: number[]; duration: number }>;
    misses: string[];
    errors: Array<{ path: string; message: string }>;
};

interface IMod {
    checkBinary(): Promise<{ ok: boolean; path: string; error?: string }>;
    calculateFingerprint(filePath: string): Promise<CalcResult>;
    preflight(filePaths: string[]): Promise<PreflightResult>;
    fileHash(
        filePath: string,
    ): Promise<{ status: 'success'; hash: string } | { status: 'error'; message: string }>;
    cacheInfo(): Promise<{
        path: string;
        sizeBytes: number;
        exists: boolean;
        count: number;
        marksSizeBytes: number;
    }>;
    clearCache(keepMarks?: boolean): Promise<{ ok: boolean }>;
    pruneCache(keepPaths: string[]): Promise<{ removed: number }>;
    loadMarks(): Promise<string[]>;
    saveMarks(marks: string[]): Promise<{ ok: boolean }>;
}

const mod = window[CONTEXT_BRIDGE_KEY as any] as unknown as IMod;

// ─── AudioFingerprintRenderer ───

class AudioFingerprintRenderer {
    /** No-op：保持 bootstrap 调用兼容 */
    async setup() {}

    public checkBinary() {
        return mod.checkBinary();
    }

    public calculateFingerprint(filePath: string) {
        return mod.calculateFingerprint(filePath);
    }

    /**
     * 批量预检：一次 IPC 拿回全部缓存命中项，并返回需要计算的路径。
     * 预先 stat 全部文件，命中项完全跳过 fpcalc 与后续 IPC。
     */
    public preflight(filePaths: string[]) {
        return mod.preflight(filePaths);
    }

    public getFileHash(filePath: string) {
        return mod.fileHash(filePath);
    }

    public getCacheInfo() {
        return mod.cacheInfo();
    }

    /** 清空指纹缓存；keepMarks=true 时保留手动版本标记 */
    public clearCache(keepMarks?: boolean) {
        return mod.clearCache(keepMarks);
    }

    public pruneCache(keepPaths: string[]) {
        return mod.pruneCache(keepPaths);
    }

    public loadMarks() {
        return mod.loadMarks();
    }

    public saveMarks(marks: string[]) {
        return mod.saveMarks(marks);
    }
}

const audioFingerprint = new AudioFingerprintRenderer();
export default audioFingerprint;
