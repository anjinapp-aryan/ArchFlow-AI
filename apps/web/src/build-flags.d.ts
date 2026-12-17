/**
 * Build-time constants replaced by esbuild `define` in `apps/web/build.mjs`.
 *
 * `__ARCHFLOW_TEST_HOOKS__`: `true` only in the test build (`--test-hooks`), which installs the
 * browser tests' automation hook. The production build defines it as `false`, so the hook code is
 * removed from the bundle. Code reads it as
 * `typeof __ARCHFLOW_TEST_HOOKS__ === "boolean" && __ARCHFLOW_TEST_HOOKS__`, which is also safe
 * where nothing defines it.
 */
declare const __ARCHFLOW_TEST_HOOKS__: boolean;
