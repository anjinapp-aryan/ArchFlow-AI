import { describe, expect, it } from "vitest";
import { REDACTED, isSecretAssignmentKey, redactSecretText } from "../src/index.ts";

/** Best-effort credential redaction inside free text (labels, technology, user text). */

// Fake credentials built at runtime so no scanner mistakes this file for leaked secrets.
const AWS = "AKIA" + "IOSFODNN7EXAMPLE";
const ASIA = "ASIA" + "Q3EGRQEXAMPLE123";
const OPENAI = "sk-" + "proj-" + "Ab3dEf6hIj9kLm2nOp5qRs8t";
const GHP = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const GHPAT = "github_pat_" + "11ABCDEFG0123456789_abcdefghijklmnop";
const SLACK = "xoxb-" + "1234567890-0987654321-AbCdEfGh";
const GOOGLE = "AIza" + "SyD-1a2B3c4D5e6F7g8H9i0J1k2L3m4N5o6";
const GITLAB = "glpat-" + "x1Y2z3A4b5C6d7E8f9G0";
const STRIPE = "sk_" + "live_" + "4eC39HqLyjWDarjtT1zdp7dc";
const JWT =
  "eyJhbGciOiJIUzI1NiJ9" +
  "." +
  "eyJzdWIiOiIxMjM0NTY3ODkwIn0" +
  "." +
  "dBjftJeZ4CVPmB92K27uhbUJU1p1r";
const PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7Vx\n-----END RSA PRIVATE KEY-----";

describe("redactSecretText: positives", () => {
  const cases: [string, string, string][] = [
    // [input, secret that must disappear, text that must stay]
    ["DB password=hunter2", "hunter2", "DB password="],
    ["password: hunter2!", "hunter2", "password:"],
    ["passwd=abc", "abc", "passwd="],
    ['{"client_secret":"s3cr3tvalue"}', "s3cr3tvalue", '"client_secret":'],
    ["api_key=abcdef123", "abcdef123", "api_key="],
    ["apikey = q1w2e3", "q1w2e3", "apikey ="],
    ["x-api-key: Zx9-Qw8", "Zx9-Qw8", "x-api-key:"],
    ["accessToken=tok_9f8e7d", "tok_9f8e7d", "accessToken="],
    ["AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCY", "wJalrXUtnFEMIK7MDENGbPxRfiCY", "AWS_"],
    ["private_key='abc123'", "abc123", "private_key="],
    ["Server=db;User Id=sa;Password=Pa55w0rd;", "Pa55w0rd", "Server=db;User Id=sa;"],
    ["AccountName=x;AccountKey=bWFueXNlY3JldA==", "bWFueXNlY3JldA", "AccountName=x;"],
    ["https://store/blob?sv=2020&sig=AbC%2Bdef", "AbC%2Bdef", "https://store/blob?sv=2020&"],
    ["connection_string=Host=db", "Host=db", "connection_string="],
    ["postgres://admin:S3cret@db.internal:5432/app", "S3cret", "postgres://admin:"],
    ["redis://:onlypass@cache:6379", "onlypass", "@cache:6379"],
    ["https://0123456789abcdef0123@github.com/x", "0123456789abcdef0123", "@github.com/x"],
    [`AWS key ${AWS} in label`, AWS, "AWS key"],
    [`temp ${ASIA}`, ASIA, "temp"],
    [`OpenAI ${OPENAI}`, OPENAI, "OpenAI"],
    [`GitHub ${GHP}`, GHP, "GitHub"],
    [`pat ${GHPAT}`, GHPAT, "pat"],
    [`Slack ${SLACK}`, SLACK, "Slack"],
    [`Maps ${GOOGLE}`, GOOGLE, "Maps"],
    [`GitLab ${GITLAB}`, GITLAB, "GitLab"],
    [`Stripe ${STRIPE}`, STRIPE, "Stripe"],
    [`Authorization: Bearer ${JWT}`, JWT, "Authorization: Bearer"],
    ["Authorization: Bearer abcDEF123456ghiJKL", "abcDEF123456ghiJKL", "Bearer"],
    ["Basic dXNlcjpwYXNzd29yZDE=", "dXNlcjpwYXNzd29yZDE", "Basic"],
    [`key ${PEM} end`, "MIIEowIBAAKCAQEA7Vx", "key"],
    ["-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC (clipped)", "MIIEvQ", ""],
  ];
  for (const [input, secret, kept] of cases)
    it(`redacts ${JSON.stringify(input).slice(0, 50)}`, () => {
      const out = redactSecretText(input);
      expect(out).not.toContain(secret);
      expect(out).toContain(REDACTED);
      expect(out).toContain(kept);
    });

  it("keeps the rest of the label", () => {
    expect(redactSecretText("Orders DB (password=hunter2) primary")).toBe(
      `Orders DB (password=${REDACTED}) primary`,
    );
    expect(redactSecretText("postgres://admin:S3cret@db:5432/app")).toBe(
      `postgres://admin:${REDACTED}@db:5432/app`,
    );
  });
});

describe("redactSecretText: negatives (ordinary architecture text stays)", () => {
  const unchanged = [
    "Orders API",
    "Token Service",
    "Auth service issues JWT tokens",
    "Token: JWT validation",
    "Password reset flow",
    "password_policy=strict",
    "token_count=4096",
    "max_tokens=4096",
    "bypass=true",
    "tokenizer=bpe",
    "Basic authentication",
    "Bearer token over HTTPS",
    "Secrets Manager",
    "API key rotation (90 days)",
    "password=${DB_PASSWORD}",
    "secret: %APP_SECRET%",
    "https://api.example.com/v1/orders",
    "git@github.com:org/repo.git",
    "ssh://git@example.com/repo",
    "task-scheduler-service-v2-2024",
    "risk-assessment-service-2024-v1",
    "sk-learn model server",
    "S3 bucket: orders-archive",
    "Kafka topic=order-events",
    "replicas=3",
    "user_id=42",
    "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0 commit",
    "AKIA prefix only",
    "eyJ alone",
  ];
  for (const s of unchanged)
    it(`keeps ${JSON.stringify(s)}`, () => expect(redactSecretText(s)).toBe(s));

  it("leaves an already redacted value alone and handles empty text", () => {
    expect(redactSecretText(`password=${REDACTED}`)).toBe(`password=${REDACTED}`);
    expect(redactSecretText("")).toBe("");
  });

  it("stays fast on hostile input", () => {
    const hostile = [
      "a=".repeat(20_000),
      "password=" + "x".repeat(50_000),
      "-----BEGIN PRIVATE KEY-----".repeat(2_000),
      "http://" + "a:".repeat(20_000),
      "sk-" + "a".repeat(50_000),
    ];
    const t0 = performance.now();
    for (const h of hostile) redactSecretText(h);
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe("isSecretAssignmentKey", () => {
  it("decides on the last word (or last two words joined)", () => {
    for (const k of [
      "password",
      "DB_PASSWORD",
      "dbPassword",
      "mysqlpassword",
      "clientSecret",
      "client_secret",
      "x-api-key",
      "apiKey",
      "AccountKey",
      "access_key",
      "accessToken",
      "private-key",
      "Pwd",
      "sig",
    ])
      expect(isSecretAssignmentKey(k), k).toBe(true);
    for (const k of [
      "token_count",
      "password_policy",
      "bypass",
      "tokenizer",
      "max_tokens",
      "secretary",
      "user",
      "key",
      "topic",
      "",
    ])
      expect(isSecretAssignmentKey(k), k).toBe(false);
  });
});
