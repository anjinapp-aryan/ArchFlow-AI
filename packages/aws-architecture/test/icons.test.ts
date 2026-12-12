import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AWS_SERVICES } from "../src/catalog.ts";
import { AWS_GROUP_STYLES } from "../src/groups.ts";
import { hasIconKey } from "../src/icon-keys.ts";
import {
  AWS_ICON_PACKAGE,
  AWS_ICON_RELEASE,
  ICON_KEYS,
  groupIcon,
  iconAsset,
  serviceIcon,
} from "../src/icons.ts";
// @ts-expect-error -- plain ESM script without type declarations
import { svgProblems } from "../../../scripts/aws-icons.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const problemsOf = svgProblems as (text: string) => string[];

describe("icon key index (validator and Worker, no SVG data)", () => {
  it("lists exactly the vendored icon keys", () => {
    for (const k of ICON_KEYS) expect(hasIconKey(k), k).toBe(true);
    expect(hasIconKey("service.does-not-exist")).toBe(false);
    const keys = JSON.parse(
      readFileSync(join(root, "packages/aws-architecture/src/icon-keys.generated.json"), "utf8"),
    ) as string[];
    expect(keys).toEqual([...ICON_KEYS]);
  });
});

describe("vendored AWS icons", () => {
  it("come from Release 24 of the official package", () => {
    expect(AWS_ICON_RELEASE).toBe("AWS Architecture Icons Release 24-2026.07.31");
    expect(AWS_ICON_PACKAGE.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(AWS_ICON_PACKAGE.url).toMatch(/^https:\/\/d1\.awsstatic\.com\//);
  });

  it("resolve for every catalogue entry", () => {
    const missing = AWS_SERVICES.filter((s) => !iconAsset(s.icon)).map((s) => s.id);
    expect(missing).toEqual([]);
    for (const s of AWS_SERVICES) expect(serviceIcon(s.id)?.key).toBe(s.icon);
    expect(serviceIcon("aws.no-such-service")).toBeUndefined();
  });

  it("resolve for every group style icon, with the dark AWS Cloud variant", () => {
    for (const style of Object.values(AWS_GROUP_STYLES))
      if (style.icon !== null) expect(iconAsset(style.icon), style.kind).toBeDefined();
    for (const key of [
      "group.aws-cloud",
      "group.aws-account",
      "group.region",
      "group.vpc",
      "group.public-subnet",
      "group.private-subnet",
      "group.auto-scaling-group",
    ])
      expect(iconAsset(key)?.kind, key).toBe("group");
    expect(groupIcon("group.aws-cloud", { dark: true })?.key).toBe("group.aws-cloud.dark");
    expect(groupIcon("group.region", { dark: true })?.key).toBe("group.region");
  });

  it("are exactly the referenced icons, sorted, and every one is safe and hash-pinned", () => {
    const referenced = new Set([
      ...AWS_SERVICES.map((s) => s.icon),
      ...Object.values(AWS_GROUP_STYLES).flatMap((g) => (g.icon === null ? [] : [g.icon])),
    ]);
    const extra = ICON_KEYS.filter((k) => !referenced.has(k.replace(/\.dark$/, "")));
    expect(extra).toEqual([]);
    expect([...ICON_KEYS]).toEqual([...ICON_KEYS].sort());
    for (const key of ICON_KEYS) {
      const a = iconAsset(key)!;
      expect(problemsOf(a.svg), key).toEqual([]);
      const bytes = readFileSync(join(root, ...a.file.split("/")));
      expect(createHash("sha256").update(bytes).digest("hex"), key).toBe(a.sha256);
      expect(a.file.endsWith(a.source), key).toBe(true);
    }
  });

  it("safety check refuses active or external content", () => {
    const ok =
      '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><use xlink:href="#a"/><path fill="url(#g)"/></svg>';
    expect(problemsOf(ok)).toEqual([]);
    const bad = [
      "<svg><script>alert(1)</script></svg>",
      '<svg onload="x()"></svg>',
      "<svg><foreignObject/></svg>",
      '<svg><image href="a.png"/></svg>',
      "<svg><style>*{}</style></svg>",
      '<!DOCTYPE svg [<!ENTITY x "y">]><svg/>',
      '<svg><use href="https://example.com/a.svg#x"/></svg>',
      '<svg><path fill="url(https://example.com/x)"/></svg>',
      '<svg><a xlink:href="javascript:x()"/></svg>',
    ];
    for (const b of bad) expect(problemsOf(b).length, b).toBeGreaterThan(0);
  });

  it("scripts/aws-icons.mjs --check passes", () => {
    const r = spawnSync(process.execPath, [join(root, "scripts", "aws-icons.mjs"), "--check"], {
      encoding: "utf8",
    });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });
});
