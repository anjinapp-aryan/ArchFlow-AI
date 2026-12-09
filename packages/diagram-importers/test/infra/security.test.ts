import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import type { ImportResult } from "../../src/common.ts";
import { importCompose } from "../../src/infra/compose.ts";
import { detectInfraFormat } from "../../src/infra/detect.ts";
import { looksSecret, safeAttrs, safeValue } from "../../src/infra/graph.ts";
import { parseHcl, parseTfJson } from "../../src/infra/hcl.ts";
import { importKubernetes } from "../../src/infra/kubernetes.ts";
import { importOpenApi } from "../../src/infra/openapi.ts";
import { importTerraform, importTerraformFiles } from "../../src/infra/terraform.ts";

/**
 * Adversarial QA of the infrastructure importers (Phase 4): hostile input must never hang,
 * crash, pollute prototypes or carry a literal secret into the canonical document or into an
 * issue message; identities must be stable. Time budgets are generous (CI machines vary) but
 * far below what the quadratic / backtracking versions of the code took.
 */

const timed = <T>(f: () => T): { value: T; ms: number } => {
  const t0 = performance.now();
  const value = f();
  return { value, ms: performance.now() - t0 };
};
const docOf = (r: ImportResult): CanonicalDocument => {
  if (!r.ok) throw new Error(JSON.stringify(r.errors).slice(0, 500));
  return r.document;
};
const everything = (r: ImportResult): string => JSON.stringify(r);
const protoClean = () => {
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  expect(({} as Record<string, unknown>).image).toBeUndefined();
  expect(Object.keys(Object.prototype)).toEqual([]);
};
const ids = (d: CanonicalDocument) => ({
  nodes: d.diagram.nodes.map((n) => `${n.id}|${n.provenance?.ref}`).sort(),
  edges: d.diagram.edges.map((e) => `${e.id}|${e.from}>${e.to}`).sort(),
  groups: d.diagram.groups.map((g) => g.id).sort(),
});

// Distinctive secret literals: none of them may appear anywhere in an import result.
const S = {
  pwd: "hunter2-PWD-literal",
  stripe: "sk_live_51HxQaBcDeFgHiJkLmNoPq",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl",
  ghp: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
  query: "QUERYSECRET987",
  conn: "ConnStrPass555",
  userinfo: "userinfoPass777",
  pem: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
  akia: "AKIAIOSFODNN7EXAMPLE",
  json: "jsonSnippetSecret42",
};
const noSecret = (r: ImportResult) => {
  const all = everything(r);
  for (const [k, v] of Object.entries(S)) expect(all, `secret ${k} leaked`).not.toContain(v);
};

describe("secret redaction", () => {
  it("safeValue redacts well-known token formats, credential URLs and secret query parameters", () => {
    for (const v of [
      S.stripe,
      S.jwt,
      S.ghp,
      `https://api.example.com/v1?api_key=${S.query}`,
      `https://x.example.com/?a=1&access_token=${S.query}`,
      `Server=db;User Id=sa;Password=${S.conn}`,
      `postgres://app:${S.userinfo}@db:5432/x`,
      `https://${S.ghp}@github.com/o/r.git`,
      `-----BEGIN RSA PRIVATE KEY-----\n${S.pem}`,
      S.akia,
      "xoxb-1234567890-abcdefghij",
      "AIzaSyA1234567890abcdefghijklmnopqrstu",
    ])
      expect(safeValue("value", v), v).toBe("[redacted]");
    for (const k of ["DB_PWD", "JWT_SECRET", "signing_key", "ENCRYPTION_KEY", "bearer"])
      expect(safeValue(k, "plain"), k).toBe("[redacted]");
    // ordinary configuration stays readable
    for (const [k, v] of [
      ["image", "nginx:1.27"],
      ["hash_key", "id"],
      ["ingress", "tcp 443 from 0.0.0.0/0; tcp 22 from 10.0.0.0/8"],
      ["servers", "https://api.example.com/v1"],
      ["security_schemes", "api_key=apiKey header name=X-API-Key; bearer=http bearer"],
    ])
      expect(safeValue(k!, v), k).toBe(v);
  });

  it("probes a bounded prefix, so hostile multi-megabyte values stay fast", () => {
    const { ms } = timed(() => {
      for (const v of [
        "://a:".repeat(400_000),
        "?".repeat(2_000_000),
        "?" + "pass".repeat(500_000),
        "-----BEGIN " + "A ".repeat(500_000),
        "a".repeat(3_000_000) + "!",
      ])
        looksSecret(v);
    });
    expect(ms).toBeLessThan(2000);
  });

  it("safeAttrs keeps own keys only and never touches prototypes", () => {
    const a = safeAttrs([
      ["constructor", "x"],
      ["toString", "y"],
      ["__proto__", "z"],
      ["hasOwnProperty", "w"],
    ])!;
    expect(Object.keys(a).sort()).toEqual(["constructor", "hasOwnProperty", "toString"]);
    expect(Object.getPrototypeOf(a)).toBe(Object.prototype);
    protoClean();
  });

  it("Compose: no literal secret reaches the document (env, build args, URLs, connection strings)", () => {
    const r = importCompose(
      `services:
  web:
    image: nginx
    environment:
      DB_PWD: ${S.pwd}
      STRIPE_KEY: ${S.stripe}
      SESSION_JWT: "${S.jwt}"
      REPO: "https://${S.ghp}@github.com/o/r"
      UPSTREAM: "https://api.example.com/x?api_key=${S.query}"
      CONN: "Server=db;User Id=sa;Password=${S.conn}"
      DATABASE_URL: "postgres://app:${S.userinfo}@db:5432/x"
      AWS_KEY_ID: ${S.akia}
    build:
      context: .
      args:
        - NPM_TOKEN=${S.pwd}
  db:
    image: postgres
`,
      { fileName: "docker-compose.yml" },
    );
    const d = docOf(r);
    noSecret(r);
    const web = d.diagram.nodes.find((n) => n.label === "web")!;
    expect(web.provenance?.attrs?.secrets_inline).toBe("true");
    // the URL relationship is still inferred, with the credential replaced
    expect(d.diagram.edges.some((e) => e.provenance?.inferred)).toBe(true);
  });

  it("OpenAPI: credentials in server URLs and OAuth URLs are redacted", () => {
    const r = importOpenApi(
      `openapi: 3.0.3
info: {title: T, version: "1"}
servers:
  - url: https://api.example.com/v1?api_key=${S.query}
  - url: https://${S.ghp}@api2.example.com
components:
  securitySchemes:
    oauth:
      type: oauth2
      flows:
        clientCredentials:
          tokenUrl: https://idp.example.com/token?client_secret=${S.query}
          scopes: {}
paths:
  /a:
    get:
      security: [{oauth: []}]
      responses: {"200": {description: ok}}
`,
      { fileName: "openapi.yaml" },
    );
    docOf(r);
    noSecret(r);
  });

  it("Kubernetes: Secret data, env values, args and ConfigMap values are never copied", () => {
    const r = importKubernetes(
      `apiVersion: v1
kind: Secret
metadata: {name: creds}
stringData:
  password: ${S.pwd}
data:
  token: ${Buffer.from(S.stripe).toString("base64")}
---
apiVersion: v1
kind: ConfigMap
metadata: {name: cfg}
data:
  DATABASE_URL: "postgres://app:${S.userinfo}@db:5432/x"
  STRIPE: ${S.stripe}
---
apiVersion: v1
kind: Service
metadata: {name: ext}
spec:
  type: ExternalName
  externalName: "https://${S.ghp}@x.example.com"
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  annotations: {note: "${S.jwt}"}
spec:
  replicas: 2
  selector: {matchLabels: {app: api}}
  template:
    metadata: {labels: {app: api}}
    spec:
      containers:
        - name: c
          image: registry.example.com/api:1
          args: ["--password=${S.pwd}", "--db=postgres://u:${S.userinfo}@db/x"]
          envFrom: [{configMapRef: {name: cfg}}, {secretRef: {name: creds}}]
          env:
            - {name: API_TOKEN, value: "${S.query}"}
            - {name: CONN, value: "Server=db;Password=${S.conn}"}
            - {name: K, value: "${S.akia}"}
`,
      { fileName: "k8s.yaml" },
    );
    docOf(r);
    noSecret(r);
    expect(everything(r)).not.toContain(Buffer.from(S.stripe).toString("base64"));
  });

  it("Terraform: literal secrets, variable defaults and module source tokens are never copied", () => {
    const r = importTerraform(
      `variable "db_password" {
  default = "${S.pwd}"
}
module "net" {
  source = "git::https://oauth2:${S.userinfo}@gitlab.example.com/net.git?ref=v1"
}
module "net2" {
  source = "https://example.com/mod.zip?access_token=${S.query}"
}
resource "aws_db_instance" "db" {
  identifier = "main"
  engine     = "postgres"
  password   = "${S.pwd}"
  username   = "admin"
  tags = { Name = "main-db", Token = "${S.ghp}" }
}
resource "aws_lambda_function" "fn" {
  function_name = "fn"
  environment {
    variables = {
      STRIPE = "${S.stripe}"
      DSN    = "postgres://u:${S.userinfo}@db/x"
    }
  }
}
`,
      { fileName: "main.tf" },
    );
    const d = docOf(r);
    noSecret(r);
    const db = d.diagram.nodes.find((n) => n.provenance?.ref === "aws_db_instance.db")!;
    expect(db.provenance?.attrs?.secrets_inline).toBe("true");
  });

  it("JSON syntax errors never echo source text (V8 quotes a snippet of the input)", () => {
    const tf = importTerraform(`{"resource": {"password": ${S.json}}}`, { fileName: "x.tf.json" });
    expect(tf.ok).toBe(false);
    expect(everything(tf)).not.toContain(S.json);
    const oa = importOpenApi(`{"openapi": "3.0.0", "x": ${S.json}}`);
    expect(oa.ok).toBe(false);
    expect(everything(oa)).not.toContain(S.json);
    const raw = parseTfJson(`{"a": ${S.json}}`);
    expect(raw.ok).toBe(false);
    if (!raw.ok) expect(raw.error.message).not.toContain(S.json);
  });
});

describe("hostile structure", { timeout: 30_000 }, () => {
  it("prototype keys in YAML / JSON / HCL are plain data", () => {
    const compose = importCompose(
      `services:
  __proto__: {image: x, polluted: 1}
  constructor:
    image: redis
    volumes: ["constructor:/data"]
  web:
    image: nginx
    environment: {__proto__: x, constructor: y}
    depends_on: [constructor]
`,
    );
    const d = docOf(compose);
    expect(d.diagram.nodes.map((n) => n.label).sort()).toEqual(
      expect.arrayContaining(["__proto__", "constructor", "web"]),
    );
    // "constructor" is not declared under top-level volumes: reported, not hidden by the prototype
    expect(compose.warnings.some((w) => w.code === "compose.undeclared_volume")).toBe(true);
    protoClean();

    const k8s = importKubernetes(
      `apiVersion: v1
kind: Service
metadata: {name: s, labels: {__proto__: {polluted: 1}}}
spec: {selector: {constructor: x, __proto__: y}}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: d}
spec:
  selector: {matchLabels: {constructor: x}}
  template:
    metadata: {labels: {constructor: x}}
    spec: {containers: [{name: c, image: nginx}]}
`,
    );
    docOf(k8s);
    protoClean();

    const tf = importTerraform(
      `{"resource": {"aws_instance": {"__proto__": {"ami": "x"}, "constructor": {"ami": "y"}}}}`,
      { fileName: "x.tf.json" },
    );
    expect(
      docOf(tf)
        .diagram.nodes.map((n) => n.provenance?.ref)
        .sort(),
    ).toEqual(["aws_instance.__proto__", "aws_instance.constructor"]);
    protoClean();

    const hcl = importTerraform(
      `resource "aws_instance" "__proto__" {\n  tags = { __proto__ = "x", constructor = "y" }\n}\n`,
    );
    docOf(hcl);
    const oa = importOpenApi(
      `{"openapi":"3.0.0","info":{"title":"t","version":"1"},"paths":{"/__proto__":{"get":{"tags":["__proto__"],"responses":{"200":{"description":"ok"}}}}},"components":{"schemas":{"__proto__":{"type":"object"}}}}`,
    );
    docOf(oa);
    protoClean();
  });

  it("deep nesting is refused with an issue, never a stack overflow", () => {
    const deep = 20_000;
    const cases: [string, () => ImportResult][] = [
      ["yaml flow", () => importCompose(`services: ${"[".repeat(deep)}${"]".repeat(deep)}`)],
      [
        "k8s flow",
        () =>
          importKubernetes(
            `apiVersion: v1\nkind: X\nmetadata: ${"{a: ".repeat(deep)}1${"}".repeat(deep)}`,
          ),
      ],
      [
        "openapi json",
        () => importOpenApi(`{"openapi":"3.0.0","x":${"[".repeat(deep)}${"]".repeat(deep)}}`),
      ],
      [
        "tf json",
        () =>
          importTerraform(`{"resource":${"[".repeat(deep)}${"]".repeat(deep)}}`, {
            fileName: "a.tf.json",
          }),
      ],
      ["hcl blocks", () => importTerraform(`${"a {\n".repeat(deep)}${"}\n".repeat(deep)}`)],
      ["hcl brackets", () => importTerraform(`x = ${"[".repeat(deep)}${"]".repeat(deep)}\n`)],
      ["hcl templates", () => importTerraform(`x = "${'${"'.repeat(200)}"\n`)],
    ];
    for (const [name, f] of cases) {
      const { value, ms } = timed(f);
      expect(value.ok, name).toBe(false);
      expect(ms, name).toBeLessThan(5000);
    }
  });

  it("YAML alias bombs and language tags are refused or kept as plain data", () => {
    const lol = [
      "a: &a [x, x, x, x, x, x, x, x, x, x]",
      ...Array.from({ length: 9 }, (_, i) => {
        const p = String.fromCharCode(97 + i);
        const n = String.fromCharCode(98 + i);
        return `${n}: &${n} [*${p}, *${p}, *${p}, *${p}, *${p}, *${p}, *${p}, *${p}, *${p}, *${p}]`;
      }),
      "services: {s: {image: *j}}",
    ].join("\n");
    const { value, ms } = timed(() => importCompose(lol));
    expect(value.ok).toBe(false);
    expect(ms).toBeLessThan(3000);
    const tags = importCompose(
      `services:\n  s:\n    image: !!js/function "function(){globalThis.pwned=1}"\n    command: !!python/object/apply:os.system ["echo pwned"]\n`,
    );
    expect((globalThis as Record<string, unknown>).pwned).toBeUndefined();
    if (tags.ok) expect(typeof tags.document.diagram.nodes[0]?.label).toBe("string");
  });

  it("file names are provenance text only: bounded, never resolved", () => {
    const evil = `../../../../etc/passwd/${"x".repeat(5000)}\u0000<script>.yml`;
    const d = docOf(importCompose("services:\n  a: {image: nginx}\n", { fileName: evil }));
    for (const n of d.diagram.nodes)
      expect((n.provenance?.file ?? "").length).toBeLessThanOrEqual(200);
    const t = docOf(
      importTerraformFiles([
        { name: "..\\..\\windows\\system32\\a.tf", text: 'resource "aws_instance" "a" {}\n' },
        { name: "/etc/shadow.tf", text: 'resource "aws_instance" "b" {}\n' },
      ]),
    );
    expect(t.diagram.nodes.map((n) => n.provenance?.file).sort()).toEqual([
      "..\\..\\windows\\system32\\a.tf",
      "/etc/shadow.tf",
    ]);
  });
});

describe("pathological input stays fast (regressions)", { timeout: 30_000 }, () => {
  it("HCL: unbalanced brackets inside an interpolation are linear", () => {
    const { value, ms } = timed(() => parseHcl(`x = "\${${"a[".repeat(100_000)}}"\n`));
    expect(value.ok).toBe(true);
    expect(ms).toBeLessThan(3000); // was ~22 s
  });

  it(".tf.json: keys written with escapes do not make line lookup quadratic", () => {
    const keys = Array.from({ length: 60_000 }, (_, i) => `"\\u0061${i}": {}`).join(",");
    const { value, ms } = timed(() =>
      importTerraform(`{"resource":{"aws_instance":{${keys}}}}`, { fileName: "x.tf.json" }),
    );
    expect(value.ok).toBe(true);
    expect(ms).toBeLessThan(5000); // was ~30 s
  });

  it("Terraform: a security group allowing ingress from itself with many users", () => {
    let tf = `resource "aws_security_group" "sg" {\n  ingress {\n    from_port = 0\n    to_port = 0\n    protocol = "-1"\n    security_groups = [aws_security_group.sg.id]\n  }\n}\n`;
    for (let i = 0; i < 4000; i++)
      tf += `resource "aws_instance" "i${i}" {\n  vpc_security_group_ids = [aws_security_group.sg.id]\n}\n`;
    const { value, ms } = timed(() => importTerraform(tf));
    expect(ms).toBeLessThan(8000); // ~2 s alone, ~5.5 s in the full parallel suite; was ~10 s alone (quadratic)
    const d = docOf(value); // was invalid: node height above the canonical maximum
    expect(d.diagram.nodes.length).toBe(500);
    expect(value.warnings.some((w) => w.code === "terraform.too_many_components")).toBe(true);
  });

  it("a hub with more connectors than fit the node height still yields a valid document", () => {
    let oa = 'openapi: "3.0.3"\ninfo: {title: t, version: "1"}\npaths:\n';
    for (let i = 0; i < 150; i++)
      oa += `  /r${i}:\n    get:\n      tags: [t${i}]\n      responses: {"200": {description: ok}}\n`;
    const d = docOf(importOpenApi(oa));
    for (const n of d.diagram.nodes) expect(n.h).toBeLessThanOrEqual(2000);
  });

  it("Compose: hostile environment values are linear", () => {
    for (const v of ["?".repeat(1_000_000), "${".repeat(500_000), "?" + "pass".repeat(250_000)]) {
      const { value, ms } = timed(() =>
        importCompose(`services:\n  a:\n    image: x\n    environment:\n      V: "${v}"\n`),
      );
      expect(value.ok).toBe(true);
      expect(ms).toBeLessThan(3000); // "?" x 200k alone took ~13 s
    }
  });

  it("YAML line lookups are not quadratic in the size of a mapping", () => {
    let c = "services:\n";
    for (let i = 0; c.length < 1_000_000; i++) c += `  s${i}:\n    image: nginx:1\n`;
    const { value, ms } = timed(() => importCompose(c));
    expect(value.ok).toBe(true);
    expect(ms).toBeLessThan(5000); // was ~9 s for 1 MB (getIn scans every pair)
  });
});

describe("4 MB inputs (times are logged)", () => {
  const BUDGET = 15_000;
  const report = (name: string, size: number, ms: number) =>
    process.stderr.write(`[perf] ${name}: ${(size / 1e6).toFixed(1)} MB in ${ms.toFixed(0)} ms\n`);
  const fill = (head: string, unit: (i: number) => string, size = 3_950_000) => {
    const parts = [head];
    let len = head.length;
    for (let i = 0; len < size; i++) {
      const u = unit(i);
      parts.push(u);
      len += u.length;
    }
    return parts.join("");
  };

  it("Terraform", { timeout: 60_000 }, () => {
    const text = fill(
      "",
      (i) =>
        `resource "aws_instance" "i${i}" {\n  ami = "ami-123"\n  subnet_id = aws_subnet.s${i % 50}.id\n  tags = { Name = "web${i}" }\n}\n`,
    );
    const { value, ms } = timed(() => importTerraform(text));
    report("terraform", text.length, ms);
    expect(value.ok).toBe(true);
    expect(ms).toBeLessThan(BUDGET);
  });

  it("Docker Compose", { timeout: 60_000 }, () => {
    const text = fill(
      "services:\n",
      (i) =>
        `  s${i}:\n    image: nginx:1\n    environment:\n      DB_URL: postgres://u:p@s${i + 1}:5432/x\n    depends_on: [s${i + 1}]\n`,
    );
    const { value, ms } = timed(() => importCompose(text));
    report("compose", text.length, ms);
    expect(value.ok).toBe(true);
    expect(ms).toBeLessThan(BUDGET);
  });

  it("Kubernetes", { timeout: 60_000 }, () => {
    // within the 1000-document limit: ~900 documents of ~4.4 KB on average (long env lists)
    const env = (i: number) =>
      Array.from(
        { length: 170 },
        (_, k) => `        - {name: V${k}, value: "http://svc${(i + 1) % 400}:80/path"}\n`,
      ).join("");
    const text = fill(
      "",
      (i) =>
        `---\napiVersion: apps/v1\nkind: Deployment\nmetadata: {name: d${i}}\nspec:\n  selector: {matchLabels: {app: d${i}}}\n  template:\n    metadata: {labels: {app: d${i}}}\n    spec:\n      containers:\n      - name: c\n        image: nginx\n        env:\n${env(i)}---\napiVersion: v1\nkind: Service\nmetadata: {name: svc${i}}\nspec: {selector: {app: d${i}}, ports: [{port: 80}]}\n`,
    );
    const { value, ms } = timed(() => importKubernetes(text));
    report("kubernetes", text.length, ms);
    docOf(value);
    expect(ms).toBeLessThan(BUDGET);
  });

  it("OpenAPI", { timeout: 60_000 }, () => {
    const text = fill(
      'openapi: "3.0.3"\ninfo: {title: t, version: "1"}\npaths:\n',
      (i) =>
        `  /r${i}/{id}:\n    get:\n      tags: [t${i % 300}]\n      responses:\n        "200":\n          description: ok\n          content:\n            application/json:\n              schema: {$ref: "#/components/schemas/S${i % 100}"}\n`,
    );
    const { value, ms } = timed(() => importOpenApi(text));
    report("openapi", text.length, ms);
    expect(value.ok).toBe(true);
    expect(ms).toBeLessThan(BUDGET);
  });
});

describe("identity stability and determinism", () => {
  it("Terraform: same files in any order give the same document", () => {
    const a = {
      name: "a.tf",
      text: 'resource "aws_lb" "web" {}\nresource "aws_instance" "app" {}\n',
    };
    const b = {
      name: "b.tf",
      text: 'resource "aws_db_instance" "db" {}\nresource "aws_lb_target_group_attachment" "x" {\n  target_id = aws_instance.app.id\n}\n',
    };
    const one = docOf(importTerraformFiles([a, b]));
    const two = docOf(importTerraformFiles([b, a]));
    expect(JSON.stringify(two)).toBe(JSON.stringify(one));
    expect(JSON.stringify(docOf(importTerraformFiles([a, b])))).toBe(JSON.stringify(one));
  });

  it("Compose / Kubernetes / OpenAPI: same input twice is byte-identical; reordering keeps ids", () => {
    const c1 =
      "services:\n  web: {image: nginx, depends_on: [api]}\n  api: {image: node, depends_on: [db]}\n  db: {image: postgres}\n";
    const c2 =
      "services:\n  db: {image: postgres}\n  api: {image: node, depends_on: [db]}\n  web: {image: nginx, depends_on: [api]}\n";
    expect(JSON.stringify(docOf(importCompose(c1)))).toBe(JSON.stringify(docOf(importCompose(c1))));
    expect(ids(docOf(importCompose(c2)))).toEqual(ids(docOf(importCompose(c1))));

    const k1 =
      "apiVersion: v1\nkind: Service\nmetadata: {name: s}\nspec: {selector: {app: d}}\n---\napiVersion: apps/v1\nkind: Deployment\nmetadata: {name: d}\nspec:\n  template:\n    metadata: {labels: {app: d}}\n    spec: {containers: [{name: c, image: nginx}]}\n";
    const k2 = k1.split("---\n").reverse().join("---\n");
    expect(JSON.stringify(docOf(importKubernetes(k1)))).toBe(
      JSON.stringify(docOf(importKubernetes(k1))),
    );
    expect(ids(docOf(importKubernetes(k2)))).toEqual(ids(docOf(importKubernetes(k1))));

    const o1 =
      'openapi: 3.0.0\ninfo: {title: t, version: "1"}\npaths:\n  /a: {get: {tags: [x], responses: {"200": {description: ok}}}}\n  /b: {get: {tags: [y], responses: {"200": {description: ok}}}}\n';
    const o2 =
      'openapi: 3.0.0\ninfo: {title: t, version: "1"}\npaths:\n  /b: {get: {tags: [y], responses: {"200": {description: ok}}}}\n  /a: {get: {tags: [x], responses: {"200": {description: ok}}}}\n';
    expect(JSON.stringify(docOf(importOpenApi(o1)))).toBe(JSON.stringify(docOf(importOpenApi(o1))));
    expect(ids(docOf(importOpenApi(o2)))).toEqual(ids(docOf(importOpenApi(o1))));
  });

  it("every edge refers to an existing node (no dangling references survive)", () => {
    const results = [
      importTerraform(
        'resource "aws_instance" "a" {\n  depends_on = [aws_db_instance.missing, module.gone]\n  x = aws_sqs_queue.q.arn\n}\n',
      ),
      importCompose('services:\n  a: {image: x, depends_on: [ghost], links: ["phantom:p"]}\n'),
      importKubernetes(
        "apiVersion: autoscaling/v2\nkind: HorizontalPodAutoscaler\nmetadata: {name: h}\nspec: {scaleTargetRef: {kind: Deployment, name: nope}}\n---\napiVersion: v1\nkind: Service\nmetadata: {name: s}\nspec: {selector: {app: none}}\n",
      ),
    ];
    for (const r of results) {
      if (!r.ok) continue;
      const known = new Set(r.document.diagram.nodes.map((n) => n.id));
      for (const e of r.document.diagram.edges) {
        expect(known.has(e.from)).toBe(true);
        expect(known.has(e.to)).toBe(true);
      }
    }
    const compose = results[1]!;
    expect(compose.warnings.some((w) => w.code === "compose.dangling_reference")).toBe(true);
  });
});

describe("lead review items", () => {
  it("token-only userinfo (16+ characters) is redacted; short user names stay", () => {
    expect(safeValue("v", "https://ghp_xxxxxxxxxxxxxxxx@github.com/x")).toBe("[redacted]");
    expect(safeValue("v", "https://abcdefghijklmnop@github.com/x")).toBe("[redacted]");
    expect(safeValue("v", "ssh://git@github.com/o/r.git")).toBe("ssh://git@github.com/o/r.git");
  });

  it("detects Kubernetes and Compose JSON without stealing canonical, OpenAPI or tf.json", () => {
    expect(
      detectInfraFormat('{"apiVersion": "apps/v1", "kind": "Deployment", "metadata": {}}'),
    ).toBe("kubernetes");
    expect(detectInfraFormat('{"kind":"List","apiVersion":"v1","items":[]}')).toBe("kubernetes");
    expect(detectInfraFormat('{"name": "x", "services": {"web": {"image": "nginx"}}}')).toBe(
      "compose",
    );
    expect(
      detectInfraFormat(
        '{"schema": "archflow/canonical@1", "diagram": {"services": {}, "kind": "x", "apiVersion": "y"}}',
      ),
    ).toBeUndefined();
    expect(detectInfraFormat('{"openapi": "3.0.0", "paths": {}, "services": {}}')).toBe("openapi");
    expect(detectInfraFormat('{"resource": {"aws_instance": {"a": {}}}}')).toBe("terraform");
    const k = importKubernetes(
      '{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"d"},"spec":{"template":{"spec":{"containers":[{"name":"c","image":"nginx"}]}}}}',
    );
    expect(docOf(k).diagram.nodes.some((n) => n.label === "d")).toBe(true);
    expect(
      docOf(importCompose('{"services": {"web": {"image": "nginx"}}}')).diagram.nodes,
    ).toHaveLength(1);
  });

  it("Compose warns once when attributes beyond the provenance cap are dropped", () => {
    const env = Array.from({ length: 60 }, (_, i) => `      V${i}: x${i}`).join("\n");
    const r = importCompose(
      `services:
  a:
    image: x
    environment:
${env}
  b:
    image: y
    environment:
${env}
`,
    );
    docOf(r);
    expect(r.warnings.filter((w) => w.code === "compose.attributes_truncated")).toHaveLength(1);
  });
});
