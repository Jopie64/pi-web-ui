/**
 * 内联负载上限（web 客户端 / server / 内核共用，只有这一份）。
 *
 * 内联图片上限必须两端同一个数：客户端压缩与拒绝、服务端「内联 vs 落盘」判定、
 * 消息构造时的 vision 桥判定都读它。曾经客户端 3 份、服务端 5 份各写 `2 * 1024 * 1024`，
 * 只改一侧就会出现「端口已落盘返回 hash，消息构造仍按旧阈值跳过」——用户拿不到自己刚贴的图，
 * 提示里的阈值也是假的（见 docs/archive/single-source-remediation.md 批次 B）。
 *
 * 纯常量模块：不碰 DOM / 文件 / 进程，服务端（NodeNext）与浏览器（bundler）都编译它。
 * 注意：`quick-ask` 的「读文件上限」与这里的「内联图片上限」是两条不同的语义，别合并。
 */

/** 一张内联图片的硬上限（base64 解码后的字节数）。 */
export const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;

/** 给文案用的 MB 数值（提示语里的「>2MB」跟着常量走，别再手写数字）。 */
export const MAX_INLINE_IMAGE_MB = Math.round(MAX_INLINE_IMAGE_BYTES / (1024 * 1024));
