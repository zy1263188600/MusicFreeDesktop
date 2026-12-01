;; Hamming 相似度 WASM 核心（WebAssembly SIMD）
;;
;; 由 build-hamming-wasm.mjs 编译为 hammingWasm.ts 中的 base64 常量。
;; 修改后必须重新生成，命令见该脚本头部注释。
;;
;; 约定：
;;   - 内存由 JS 侧以 { initial, maximum } 创建并通过 env.memory 导入
;;   - 所有指纹按顺序平铺在一块 Int32Array 中，a/b 为字节偏移
;;   - n 为参与比较的 32 位指纹项数，allowed 为允许的最大失配位数
;;   - 返回值是失配位数；超过 allowed 时会提前返回一个更大的值，
;;     调用方用 (n*32 - m) / (n*32) 计算相似度，结果必然低于阈值
(module
  (import "env" "memory" (memory 1 4096))

  ;; popcount of 32-bit value via SWAR -> i32
  (func $pc (param $x i32) (result i32)
    (local.set $x (i32.sub (local.get $x)
      (i32.and (i32.shr_u (local.get $x) (i32.const 1)) (i32.const 1431655765))))
    (local.set $x (i32.add
      (i32.and (local.get $x) (i32.const 858993459))
      (i32.and (i32.shr_u (local.get $x) (i32.const 2)) (i32.const 858993459))))
    (local.set $x (i32.and
      (i32.add (local.get $x) (i32.shr_u (local.get $x) (i32.const 4)))
      (i32.const 252645135)))
    (i32.shr_u (i32.mul (local.get $x) (i32.const 16843009)) (i32.const 24))
  )

  ;; horizontal sum of the packed byte-counts in an i32x4 -> i32
  (func $hsum (param $v v128) (result i32)
    (local $t v128)
    (local.set $t (i32x4.shr_u
      (i32x4.mul (local.get $v) (v128.const i32x4 16843009 16843009 16843009 16843009))
      (i32.const 24)))
    (i32.add
      (i32.add (i32x4.extract_lane 0 (local.get $t)) (i32x4.extract_lane 1 (local.get $t)))
      (i32.add (i32x4.extract_lane 2 (local.get $t)) (i32x4.extract_lane 3 (local.get $t))))
  )

  ;; scalar: a,b are byte offsets, n = item count, allowed = max mismatch bits
  (func (export "hammingScalar") (param $a i32) (param $b i32) (param $n i32) (param $allowed i32) (result i32)
    (local $i i32) (local $m i32) (local $x i32)
    (block $exit
      (loop $loop
        (br_if $exit (i32.ge_u (local.get $i) (local.get $n)))
        (local.set $x (i32.xor
          (i32.load (i32.add (local.get $a) (i32.shl (local.get $i) (i32.const 2))))
          (i32.load (i32.add (local.get $b) (i32.shl (local.get $i) (i32.const 2))))))
        (local.set $m (i32.add (local.get $m) (call $pc (local.get $x))))
        (br_if $exit (i32.gt_u (local.get $m) (local.get $allowed)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $loop)
      )
    )
    (local.get $m)
  )

  ;; SIMD: 4 items per iteration, early-exit check every 16 items
  (func (export "hammingSimd") (param $a i32) (param $b i32) (param $n i32) (param $allowed i32) (result i32)
    (local $i i32) (local $m i32) (local $acc v128) (local $x v128) (local $chunk i32)
    (local.set $acc (v128.const i32x4 0 0 0 0))
    (local.set $chunk (i32.const 4))
    (block $done
      (block $tail
        (loop $loop
          (br_if $tail (i32.gt_u (i32.add (local.get $i) (i32.const 4)) (local.get $n)))
          (local.set $x (v128.xor
            (v128.load align=1 (i32.add (local.get $a) (i32.shl (local.get $i) (i32.const 2))))
            (v128.load align=1 (i32.add (local.get $b) (i32.shl (local.get $i) (i32.const 2))))))
          (local.set $x (i32x4.sub (local.get $x)
            (v128.and (i32x4.shr_u (local.get $x) (i32.const 1))
              (v128.const i32x4 1431655765 1431655765 1431655765 1431655765))))
          (local.set $x (i32x4.add
            (v128.and (local.get $x) (v128.const i32x4 858993459 858993459 858993459 858993459))
            (v128.and (i32x4.shr_u (local.get $x) (i32.const 2))
              (v128.const i32x4 858993459 858993459 858993459 858993459))))
          (local.set $x (v128.and
            (i32x4.add (local.get $x) (i32x4.shr_u (local.get $x) (i32.const 4)))
            (v128.const i32x4 252645135 252645135 252645135 252645135)))
          (local.set $acc (i32x4.add (local.get $acc) (local.get $x)))
          (local.set $i (i32.add (local.get $i) (i32.const 4)))
          (local.set $chunk (i32.sub (local.get $chunk) (i32.const 1)))
          (if (i32.eqz (local.get $chunk))
            (then
              (local.set $m (i32.add (local.get $m) (call $hsum (local.get $acc))))
              (local.set $acc (v128.const i32x4 0 0 0 0))
              (local.set $chunk (i32.const 4))
              (br_if $done (i32.gt_u (local.get $m) (local.get $allowed)))
            )
          )
          (br $loop)
        )
      )
      (local.set $m (i32.add (local.get $m) (call $hsum (local.get $acc))))
      ;; scalar tail
      (block $tend
        (loop $tloop
          (br_if $tend (i32.ge_u (local.get $i) (local.get $n)))
          (local.set $m (i32.add (local.get $m) (call $pc (i32.xor
            (i32.load (i32.add (local.get $a) (i32.shl (local.get $i) (i32.const 2))))
            (i32.load (i32.add (local.get $b) (i32.shl (local.get $i) (i32.const 2))))))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $tloop)
        )
      )
    )
    (local.get $m)
  )
)
