import { describe, expect, it } from "vitest";
import {
  HCL_LIMITS,
  parseHcl,
  parseTfJson,
  templateRefs,
  type HclBody,
} from "../../src/infra/hcl.ts";

function ok(text: string): HclBody {
  const r = parseHcl(text);
  if (!r.ok) throw new Error(`line ${r.error.line}: ${r.error.message}`);
  return r.body;
}

describe("HCL2 parser", () => {
  it("parses blocks, labels, attributes and literals with line numbers", () => {
    const b = ok(`# comment
// another
/* multi
   line */
resource "aws_lb" "web" {
  name     = "web"
  port     = 443
  ratio    = -1.5e2
  internal = false
  nothing  = null
  tags = { Name = "w", "x-y": 2 }
  list = [1, "a",
    true]
  nested {
    inner = "v"
  }
}
terraform { required_version = ">= 1.5" }
`);
    expect(b.blocks).toHaveLength(2);
    const r = b.blocks[0]!;
    expect(r).toMatchObject({ type: "resource", labels: ["aws_lb", "web"], line: 5 });
    const a = Object.fromEntries(r.body.attributes.map((x) => [x.name, x.value]));
    expect(a.name).toMatchObject({ kind: "string", value: "web", line: 6 });
    expect(a.port).toMatchObject({ kind: "number", value: 443 });
    expect(a.ratio).toMatchObject({ kind: "number", value: -150 });
    expect(a.internal).toMatchObject({ kind: "bool", value: false });
    expect(a.nothing).toMatchObject({ kind: "null" });
    expect(a.tags).toMatchObject({
      kind: "object",
      entries: [
        { key: "Name", value: { value: "w" } },
        { key: "x-y", value: { value: 2 } },
      ],
    });
    expect(a.list).toMatchObject({
      kind: "list",
      items: [{ value: 1 }, { value: "a" }, { value: true }],
    });
    expect(r.body.blocks[0]).toMatchObject({ type: "nested", line: 14 });
    expect(b.blocks[1]!.body.attributes[0]!.name).toBe("required_version");
  });

  it("keeps expressions opaque and extracts references", () => {
    const b = ok(`x = {
  a = aws_lb.web.arn
  b = "\${var.env}-\${data.aws_ami.ubuntu.id}"
  c = length(module.vpc.private_subnets) > 0 ? aws_instance.app[0].id : local.fallback
  d = [for s in aws_subnet.private : s.id]
  e = aws_instance.web.*.private_ip
  f = { for k, v in var.m : k => upper(v) }
  g = "$\${literal}"
}`);
    const obj = b.attributes[0]!.value;
    if (obj.kind !== "object") throw new Error("object expected");
    const v = Object.fromEntries(obj.entries.map((e) => [e.key, e.value]));
    expect(v.a).toMatchObject({ kind: "expr", text: "aws_lb.web.arn", refs: ["aws_lb.web.arn"] });
    expect(v.b).toMatchObject({ kind: "string", template: true });
    expect(v.b!.kind === "string" && v.b!.refs).toEqual(["var.env", "data.aws_ami.ubuntu.id"]);
    expect(v.c!.kind === "expr" && v.c!.refs).toEqual(
      expect.arrayContaining([
        "module.vpc.private_subnets",
        "aws_instance.app.id",
        "local.fallback",
      ]),
    );
    expect(v.d).toMatchObject({ kind: "expr" });
    expect(v.d!.kind === "expr" && v.d!.refs).toContain("aws_subnet.private");
    expect(v.e!.kind === "expr" && v.e!.refs).toContain("aws_instance.web");
    expect(v.f).toMatchObject({ kind: "expr" });
    expect(v.g).toMatchObject({ kind: "string", value: "${literal}", template: false });
  });

  it("parses heredocs, including indented ones with interpolation", () => {
    const b = ok(`a = <<EOF
line one
  \${aws_s3_bucket.b.arn}
EOF
b = <<-EOT
    x
      y
    EOT
c = 1
`);
    const [a, bb, c] = b.attributes;
    expect(a!.value).toMatchObject({
      kind: "string",
      value: "line one\n  ${aws_s3_bucket.b.arn}\n",
    });
    expect(a!.value.kind === "string" && a!.value.refs).toEqual(["aws_s3_bucket.b.arn"]);
    expect(bb!.value).toMatchObject({ kind: "string", value: "x\n  y\n" });
    expect(c).toMatchObject({ name: "c", line: 9 });
  });

  it("processes string escapes", () => {
    const b = ok(`s = "a\\"b\\n\\u00e9"`);
    expect(b.attributes[0]!.value).toMatchObject({ value: 'a"b\né' });
  });

  it.each([
    ['a = "unterminated', 1, /unterminated string/],
    ['a = "x\nb = 2"', 1, /unterminated string/],
    ["a = <<EOF\nnever closed\n", 1, /unterminated heredoc/],
    ["/* never closed", 1, /unterminated/],
    ['resource "a" "b" {\n  x = 1\n', 3, /not closed/],
    ["a = [1, 2\n", 2, /not closed/],
    ["a = (1]", 1, /expected \)/],
    ["}", 1, /unexpected/],
    ["a = ", 1, /expected a value/],
    ["a = 1 b = 2", 1, /expected a newline/],
    ['a = "${x"', 1, /unterminated/],
    ["a = { b }", 1, /key = value/],
    ["a = @", 1, /unexpected character/],
    ["block label {", 1, /not closed/],
  ])("rejects malformed input %j with a line", (text, line, msg) => {
    const r = parseHcl(text);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.line).toBe(line);
    expect(r.error.message).toMatch(msg);
  });

  it("bounds nesting depth (blocks, brackets, templates)", () => {
    const deepBlocks =
      "a {\n".repeat(HCL_LIMITS.maxDepth + 5) + "}\n".repeat(HCL_LIMITS.maxDepth + 5);
    const deepList = "a = " + "[".repeat(5000) + "]".repeat(5000);
    let tmpl = "x";
    for (let i = 0; i < 40; i++) tmpl = `"\${${tmpl}}"`;
    for (const text of [deepBlocks, deepList, `a = ${tmpl}`]) {
      const r = parseHcl(text);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.limit).toBe(true);
    }
  });

  it("never throws or hangs on garbage", () => {
    // deterministic pseudo-random generator (LCG), no Math.random
    let seed = 12345;
    const rnd = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed / 2 ** 32;
    };
    const alphabet = [
      '"',
      "{",
      "}",
      "[",
      "]",
      "(",
      ")",
      "=",
      "\n",
      "a",
      "1",
      "$",
      "%",
      "<<",
      "EOF",
      "#",
      "/*",
      "*/",
      "\\",
      ".",
      ",",
      ":",
      "?",
      " ",
      "-",
      "~",
      "for",
      "é",
    ];
    const start = performance.now();
    for (let n = 0; n < 2000; n++) {
      let s = "";
      const len = Math.floor(rnd() * 120);
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(rnd() * alphabet.length)];
      const r = parseHcl(s);
      expect(typeof r.ok).toBe("boolean");
      const j = parseTfJson(s);
      expect(typeof j.ok).toBe("boolean");
    }
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe("Terraform JSON syntax", () => {
  it("converts resources, modules and variables into blocks", () => {
    const r = parseTfJson(`{
  "resource": {
    "aws_instance": {
      "web": { "ami": "ami-1", "subnet_id": "\${aws_subnet.a.id}" }
    }
  },
  "module": { "vpc": { "source": "./vpc" } },
  "variable": [{ "region": { "default": "x" } }]
}`);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.body.blocks.map((b) => [b.type, ...b.labels])).toEqual([
      ["resource", "aws_instance", "web"],
      ["module", "vpc"],
      ["variable", "region"],
    ]);
    expect(r.body.blocks[0]!.line).toBe(4);
    const sub = r.body.blocks[0]!.body.attributes[1]!.value;
    expect(sub.kind === "string" && sub.refs).toEqual(["aws_subnet.a.id"]);
  });

  it("reports invalid and too-deep JSON", () => {
    const bad = parseTfJson('{\n  "resource": {\n    "a": ,\n}');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.line).toBeGreaterThanOrEqual(1);
    const deep = parseTfJson("[".repeat(500) + "]".repeat(500));
    expect(deep.ok).toBe(false);
    if (!deep.ok) expect(deep.error.limit).toBe(true);
    expect(parseTfJson("[]").ok).toBe(false);
  });

  it("extracts references from template strings", () => {
    expect(templateRefs("${aws_lb.a.dns_name}/x/${var.y}")).toEqual(["aws_lb.a.dns_name", "var.y"]);
    expect(templateRefs("plain")).toEqual([]);
    expect(templateRefs("${unterminated")).toEqual([]);
  });
});
