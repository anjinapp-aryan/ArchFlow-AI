import keys from "./icon-keys.generated.json" with { type: "json" };

/**
 * Keys of the vendored AWS icons, without the SVG data. Server code (the API Worker) and the
 * structural validator need to know whether an icon key resolves but never draw an icon; they
 * import this small index instead of `icons.ts` so the roughly 540 KB of SVG text stays out of
 * their bundles. `icon-keys.generated.json` is written by `node scripts/aws-icons.mjs --from`
 * and checked against the manifest by `--check` and a unit test.
 */
const KEY_SET: ReadonlySet<string> = new Set(keys as string[]);

/** Whether `key` (`service.*`, `resource.*`, `group.*`) is a vendored icon. */
export const hasIconKey = (key: string): boolean => KEY_SET.has(key);
