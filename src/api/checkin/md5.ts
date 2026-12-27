/**
 * 极简 MD5（小写十六进制）。
 *
 * 为什么要自己带一份：MiniMax 的 `x-signature` / `yy` 两个签名都是 MD5，
 * 而 **WebCrypto 里没有 MD5**（浏览器只给 SHA-1/256/384/512）。npm 装个
 * `js-md5` 也行，但这里只有一处用得上，手写 60 行比多一个依赖更省事，
 * 也避免打包体积和供应链。
 *
 * 实现照 RFC 1321。输入只用于短串（签名原文几十字节），不需要流式接口。
 */
const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]

const K = new Uint32Array(64)
for (let i = 0; i < 64; i += 1) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0

function utf8Bytes(input: string): Uint8Array {
  return new TextEncoder().encode(input)
}

/** 返回 32 位小写十六进制串。 */
export function md5(input: string): string {
  const msg = utf8Bytes(input)
  const bitLen = msg.length * 8
  // 补位：0x80 → 若干 0 → 长度（8 字节小端），总长对齐到 64 的倍数
  const padded = new Uint8Array((((msg.length + 8) >> 6) + 1) << 6)
  padded.set(msg)
  padded[msg.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, bitLen >>> 0, true)
  view.setUint32(padded.length - 4, Math.floor(bitLen / 0x100000000), true)

  let a0 = 0x67452301
  let b0 = 0xefcdab89
  let c0 = 0x98badcfe
  let d0 = 0x10325476

  const M = new Uint32Array(16)
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i += 1) M[i] = view.getUint32(off + i * 4, true)
    let A = a0
    let B = b0
    let C = c0
    let D = d0
    for (let i = 0; i < 64; i += 1) {
      let F: number
      let g: number
      if (i < 16) {
        F = (B & C) | (~B & D)
        g = i
      } else if (i < 32) {
        F = (D & B) | (~D & C)
        g = (5 * i + 1) % 16
      } else if (i < 48) {
        F = B ^ C ^ D
        g = (3 * i + 5) % 16
      } else {
        F = C ^ (B | ~D)
        g = (7 * i) % 16
      }
      const tmp = D
      D = C
      C = B
      const sum = (A + F + K[i] + M[g]) >>> 0
      const rot = S[i]
      B = (B + ((sum << rot) | (sum >>> (32 - rot)))) >>> 0
      A = tmp
    }
    a0 = (a0 + A) >>> 0
    b0 = (b0 + B) >>> 0
    c0 = (c0 + C) >>> 0
    d0 = (d0 + D) >>> 0
  }

  const words = [a0, b0, c0, d0]
  let hex = ''
  for (const w of words) {
    for (let i = 0; i < 4; i += 1) hex += ((w >>> (i * 8)) & 0xff).toString(16).padStart(2, '0')
  }
  return hex
}
