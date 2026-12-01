import { defineConfig } from 'tsup';

export default defineConfig([
  // Standard npm build (CJS): single file, peer dependencies kept external.
  // esbuild 的 chunk splitting 只支持 ESM，所以 CJS 不出子路径入口。
  {
    entry: ['src/index.ts'],
    format: ['cjs'],
    dts: true,
    clean: false,
  },
  // ESM build: main entry + opt-in backend entries (`zen-fs-config/backends/*`).
  // `splitting: true` 是功能要求而非优化：registry 必须落进共享 chunk，主入口
  // 与子路径入口才会引用同一份 registry（单实例）；否则宿主注册的后端在
  // configurator 里看不见，且静默失败。
  {
    entry: [
      'src/index.ts',
      'src/backends/gitee.ts',
      'src/backends/github.ts',
      'src/backends/remotestorage.ts',
      'src/backends/webdav.ts',
    ],
    format: ['esm'],
    dts: true,
    splitting: true,
    clean: false,
  },
  // Browser IIFE build: bundles ALL dependencies into a single file that
  // can be loaded directly via <script src="..."> in any HTML page.
  // Exposes the library on window.ZenFSConfig.
  {
    entry: { 'zen-fs-config': 'src/index.ts' },
    format: ['iife'],
    globalName: 'ZenFSConfig',
    platform: 'browser',
    target: 'es2020',
    // Bundle every dependency (including peer deps) into the single file
    noExternal: [/.*/],
    // Avoid splitting so we get exactly one .js file
    splitting: false,
    clean: false,
    // Output as dist/zen-fs-config.js (no .global suffix)
    outExtension: () => ({ js: '.js' }),
    // Drop Node.js-only references; browser-safe fallbacks exist in code
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  },
]);
