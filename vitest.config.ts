import { defineConfig } from 'vitest/config';

/**
 * 全量 67 个测试文件默认并行跑，重 IO/同步场景的用例在 CPU 争抢下会超过
 * vitest 默认的 5s 超时（例如 directory-tombstone 的 "reads directory
 * tombstones" 单跑 1.4s、全量下被拖到 5s+）。超时是负载问题，不是语义问题，
 * 统一放宽到 20s，避免把并发压力误报成功能回归。
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});