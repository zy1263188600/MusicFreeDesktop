# Hamming WASM 维护说明

指纹两两比对的核心在 `hamming.wat`，编译后以 base64 内联在 `hammingWasm.ts` 里。
**修改 `hamming.wat` 后必须重新生成，否则运行时用的还是旧二进制。**

## 重新生成

在仓库根目录执行：

```bash
# wabt 只是编译期工具，不进项目依赖
npm i --no-save --no-package-lock wabt

node scripts/build-hamming-wasm.mjs
```

脚本会：

1. 读取 `src/infra/audioFingerprint/common/hamming.wat`
2. 用 wabt 编译成 wasm（当前约 629 字节）
3. 替换 `hammingWasm.ts` 里的 `const WASM_BASE64 = '...'`

生成成功会打印：

```text
已更新 WASM_BASE64：wasm 629 字节，base64 840 字符
```

跑完可以删掉临时依赖：

```bash
rm -rf node_modules/wabt
```

## 生成后验证

```bash
npx tsc --noEmit -p tsconfig.json
npx eslint src/infra/audioFingerprint/common/hammingWasm.ts
```

再跑一次去重弹窗的音纹模式，确认对比结果与修改前一致。
`hammingWasm.ts` 会在运行时用 `WebAssembly.validate` 探测 SIMD 支持，
不支持时自动回退到等价的 JS 实现，不需要额外处理。

## 为什么内联而不是放 .wasm 文件

webpack / asar 打包后资源路径会变，`fs.readFile` 和 `fetch` 都要额外处理路径。
wasm 只有 629 字节，base64 后 840 个字符，内联零路径问题、零加载失败风险。

## 兼容性

`hammingWasm.ts` 的加载流程：

1. `WebAssembly.validate(bytes)` 检查当前 CPU 是否支持 SIMD（x64 需要 SSE4.1，ARM64 需要 NEON）
2. 不支持、wasm 被禁用、编译或实例化抛错 → 回退 `JsPoolMatcher`
3. 回退实现的判定逻辑与 `common/fingerprint.ts` 的 `hammingSimilarity` 一致，只是慢 2–4 倍
