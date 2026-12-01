/**
 * 把 hamming.wat 编译成 hammingWasm.ts 里的内联 base64。
 *
 * 用法（需要临时安装 wabt，不加入项目依赖）：
 *   npm i --no-save wabt
 *   node scripts/build-hamming-wasm.mjs
 *
 * 之所以内联而不是作为 .wasm 资源：webpack / asar 打包后资源路径会变，
 * 内联只有 840 个字符，零路径问题。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const watPath = path.join(root, 'src/infra/audioFingerprint/common/hamming.wat');
const outPath = path.join(root, 'src/infra/audioFingerprint/common/hammingWasm.ts');

let wabt;
try {
    wabt = await import('wabt');
} catch {
    console.error('缺少 wabt，请先执行：npm i --no-save wabt');
    process.exit(1);
}

const wabtModule = await (wabt.default ?? wabt)();
const parsed = wabtModule.parseWat('hamming.wat', fs.readFileSync(watPath, 'utf-8'));
const { buffer } = parsed.toBinary({});
parsed.destroy?.();

const base64 = Buffer.from(buffer).toString('base64');
const source = fs.readFileSync(outPath, 'utf-8');
const replaced = source.replace(
    /const WASM_BASE64 =\s*'[^']*';/,
    `const WASM_BASE64 =\n    '${base64}';`,
);
if (replaced === source) {
    console.error('hammingWasm.ts 中没找到 WASM_BASE64 占位');
    process.exit(1);
}

fs.writeFileSync(outPath, replaced, 'utf-8');
console.log(`已更新 WASM_BASE64：wasm ${buffer.length} 字节，base64 ${base64.length} 字符`);
