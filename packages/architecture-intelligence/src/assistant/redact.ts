import { isSecretKey, looksSecret } from "@archflow/diagram-importers";

/**
 * Best-effort detection and redaction of likely credentials in data sent to an AI provider
 * (architecture context, user text). It is pattern matching, not a guarantee: it catches common
 * credential shapes (secret-named keys, well-known token formats, URLs with a password, PEM
 * blocks, JWTs) and will miss secrets that look like ordinary words.
 *
 * Whole attribute values reuse the infrastructure importers' detectors (`isSecretKey`,
 * `looksSecret` in `@archflow/diagram-importers` infra/graph.ts) and the same `[redacted]`
 * marker. Spans inside free text are found by `redactSecretText` below, whose token families
 * follow the importers' `SECRET_VALUE` list (plus GitLab tokens, and a digit required in `sk-`
 * tokens so names like `sk-cluster-autoscaler` stay). It lives here rather than in the importers
 * so the importer browser bundle does not grow.
 *
 * Pure, no DOM, no network. Every pattern is linear or has bounded quantifiers.
 */

/** Fixed marker that replaces a redacted value (same as the importers). */
export const REDACTED = "[redacted]";

// --- spans inside free text -------------------------------------------------------------------

/** PEM private key or certificate block (the END line may have been cut off by clipping). */
const PEM_BLOCK =
  /-----BEGIN [A-Z ]{0,40}(?:PRIVATE KEY|CERTIFICATE)-----[\s\S]*?(?:-----END [A-Z ]{0,40}-----|$)/g;
/** `scheme://user:password@`: the password is replaced, scheme and user name are kept. */
const URL_PASSWORD = /\b([A-Za-z][A-Za-z0-9+.-]{0,30}:\/\/)([^/\s:@]{0,256}):([^/\s@]{1,256})@/g;
/** `scheme://<16+ character token>@` (a token used as the user name). */
const URL_TOKEN_USER = /\b([A-Za-z][A-Za-z0-9+.-]{0,30}:\/\/)([^/\s:@[\]]{16,256})@/g;
/** Well-known token formats (same families as `SECRET_VALUE`, plus GitLab), replaced whole. */
const TOKEN =
  /\b(?:(?:AKIA|ASIA)[0-9A-Z]{16}|[spr]k_(?:live|test)_[A-Za-z0-9]{8,}|sk-(?=[A-Za-z0-9_-]{0,300}\d)[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)/g;
/**
 * `Bearer <token>` / `Basic <base64>` credentials in an Authorization-style phrase (the token
 * must contain a digit, so "Basic authentication" stays).
 */
const AUTH_SCHEME =
  /\b(Bearer|Basic)([ \t]+)(?=[A-Za-z0-9._~+/-]{0,300}\d)[A-Za-z0-9._~+/-]{12,}=*/g;
/**
 * `key=value`, `key: value`, `"key": "value"`, `;Password=value`: the value is replaced when the
 * key names a secret (`isSecretAssignmentKey`). The key must start at a word boundary.
 */
const ASSIGNMENT =
  /(^|[^A-Za-z0-9_.-])([A-Za-z][A-Za-z0-9_.-]{0,63})(["']?[ \t]{0,8}[:=][ \t]{0,8})("[^"\n]{0,512}"|'[^'\n]{0,512}'|[^\s,;&"'<>(){}[\]]{1,512})/g;

/** Key words (or last two words joined) that name a secret in `key=value` text. */
const SECRET_WORDS = new Set([
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "pass",
  "secret",
  "token",
  "apikey",
  "accesskey",
  "secretkey",
  "privatekey",
  "clientsecret",
  "credential",
  "credentials",
  "connectionstring",
  "accountkey",
  "authtoken",
  "sas",
  "sig",
  "signature",
]);
/** A last key word ending in one of these also names a secret (`dbpassword`, `accesstoken`). */
const SECRET_SUFFIXES = [
  "password",
  "passwd",
  "passphrase",
  "secret",
  "token",
  "apikey",
  "accesskey",
  "privatekey",
  "secretkey",
];

/**
 * True when a key in free text (`DB_PASSWORD`, `clientSecret`, `x-api-key`, `AccountKey`) names
 * a secret. Only the last word (or the last two joined) decides, so `token_count`,
 * `password_policy`, `bypass` or `tokenizer` are not secret names.
 */
export function isSecretAssignmentKey(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
  const last = words[words.length - 1];
  if (last === undefined) return false;
  const lastTwo = words.slice(-2).join("");
  return (
    SECRET_WORDS.has(last) ||
    SECRET_WORDS.has(lastTwo) ||
    SECRET_SUFFIXES.some((s) => last.endsWith(s))
  );
}

/**
 * Value after a `key:` separator worth redacting. With `=` every value counts; with `:` (also
 * used in prose: "Token: JWT validation") an unquoted value must contain a non-letter or be at
 * least 12 letters long, so ordinary words stay.
 */
function assignmentValueIsSecret(sep: string, value: string): boolean {
  if (value.startsWith("$") || value.startsWith("%")) return false; // ${VAR}, %VAR% references
  if (value === REDACTED) return false;
  if (sep.includes("=")) return true;
  if (value.startsWith('"') || value.startsWith("'")) return value.length > 2;
  return /[^A-Za-z]/.test(value) || value.length >= 12;
}

/**
 * Replaces likely credentials inside free text with `REDACTED`, keeping everything else (key
 * names, URL scheme / user / host, surrounding words). Best-effort: see the module comment.
 */
export function redactSecretText(text: string): string {
  if (text.length === 0) return text;
  return text
    .replace(PEM_BLOCK, REDACTED)
    .replace(URL_PASSWORD, (_m, scheme: string, user: string) => `${scheme}${user}:${REDACTED}@`)
    .replace(URL_TOKEN_USER, (_m, scheme: string) => `${scheme}${REDACTED}@`)
    .replace(TOKEN, REDACTED)
    .replace(AUTH_SCHEME, (_m, scheme: string, space: string) => `${scheme}${space}${REDACTED}`)
    .replace(ASSIGNMENT, (m, pre: string, key: string, sep: string, value: string) =>
      isSecretAssignmentKey(key) && assignmentValueIsSecret(sep, value)
        ? `${pre}${key}${sep}${value.startsWith('"') ? `"${REDACTED}"` : value.startsWith("'") ? `'${REDACTED}'` : REDACTED}`
        : m,
    );
}

// --- structured data -------------------------------------------------------------------------

/**
 * Best-effort redaction of likely credentials in structured data sent to an AI provider:
 *
 * - Every free-text string: credential spans are replaced by `[redacted]` (`redactSecretText`),
 *   the rest of the text is kept.
 * - Ids (`id`, `from`, `to`, `fingerprint`, keys ending in `Id`/`Ids`) are left exactly as they
 *   are when they match the canonical id rule, so id cross-checks keep working.
 * - Attribute records (`attrs`, `properties`): the whole value is replaced when the key names a
 *   secret or the value as a whole looks like one (long base64/hex, tokens, URLs with a password).
 * - Change details (`{ field, before, after }`): `before`/`after` are replaced when `field` names
 *   a secret.
 *
 * Returns a new value; never mutates the input. Objects keep their keys and arrays their length.
 */
export function redactSecrets<T>(value: T): T {
  return walk(value, undefined, false) as T;
}

const ID_KEY = /^(?:id|ids|from|to|fingerprint)$|(?:Id|Ids)$/;
/** The canonical id rule (`IdSchema`). */
const ID_VALUE = /^[A-Za-z0-9_.:-]{1,64}$/;
const RECORD_KEYS = new Set(["attrs", "properties"]);

function walk(v: unknown, key: string | undefined, inRecord: boolean): unknown {
  if (typeof v === "string") {
    if (inRecord && key !== undefined && (isSecretKey(key) || looksSecret(v)))
      return v.length > 0 ? REDACTED : v;
    if (key !== undefined && ID_KEY.test(key) && ID_VALUE.test(v)) return v;
    return redactSecretText(v);
  }
  if (Array.isArray(v)) return v.map((x) => walk(x, key, false));
  if (typeof v === "object" && v !== null) {
    const src = v as Record<string, unknown>;
    const secretField = typeof src.field === "string" && isSecretKey(src.field);
    const record = key !== undefined && RECORD_KEYS.has(key);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(src)) {
      if (secretField && (k === "before" || k === "after") && typeof x === "string") {
        out[k] = x.length > 0 ? REDACTED : x;
        continue;
      }
      // define (not assign) so a "__proto__" key stays a plain property
      Object.defineProperty(out, k, {
        value: walk(x, k, record),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return v;
}
