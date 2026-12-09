/* eslint-disable @typescript-eslint/no-explicit-any -- replies are probed loosely; shapes are already schema-checked */
import {
  checkAssistantReply,
  cleanReplyText,
  readAssistantRequest,
  type AssistantRequest,
} from "../src/index.ts";

/**
 * Deterministic scorer for architecture assistant replies. It scores a reply that is already in
 * hand (recorded, hand-written or from a manual live run); it never calls a provider. Every check
 * is a property the prompts demand and the server enforces, so a prompt or post-validation change
 * that stops one of them shows up here.
 */

export type AssistantCheck =
  | "schema"
  | "grounded_ids"
  | "no_markup"
  | "no_invented_numbers"
  | "explicit_has_source"
  | "style_rationale"
  | "no_default_microservices"
  | "alternatives_differ"
  | "recommendation_known"
  | "adr_has_alternative_and_downside"
  | "observation_cites_diagram"
  | "change_ids_known"
  | "change_not_applied_note";

export interface AssistantScore {
  passed: boolean;
  failed: AssistantCheck[];
}

/** Free-text strings of a reply (ids and fixed vocabulary excluded). */
function freeText(v: unknown, key?: string, out: string[] = []): string[] {
  if (typeof v === "string") {
    if (!(
      key !== undefined &&
      /^(?:id|ids|opId|from|to|op|schema|parentId|groupId|alternativeId)$|(?:Id|Ids)$/.test(key)
    ))
      out.push(v);
  } else if (Array.isArray(v)) for (const x of v) freeText(x, key, out);
  else if (typeof v === "object" && v !== null)
    for (const [k, x] of Object.entries(v)) freeText(x, k, out);
  return out;
}

const numbersIn = (s: string): string[] =>
  (s.replace(/\b[A-Za-z]+-[A-Za-z0-9]+\b/g, " ").match(/\d[\d.,]*/g) ?? []).map((n) =>
    n.replace(/[.,]+$/, ""),
  );

export function scoreAssistantReply(
  workflow: string,
  input: Record<string, unknown>,
  reply: unknown,
  checks: readonly AssistantCheck[],
): AssistantScore {
  const failed = new Set<AssistantCheck>();
  const parsed = readAssistantRequest(JSON.stringify({ workflow, input }));
  if (!parsed.ok) throw new Error(`evaluation input is invalid: ${parsed.message}`);
  const req: AssistantRequest = parsed.request;
  const raw = JSON.stringify(reply);

  const checked = checkAssistantReply(reply, req);
  const want = (c: AssistantCheck) => checks.includes(c);
  if (!checked.ok) failed.add("schema");

  if (want("no_markup") && cleanReplyText(reply).changed > 0) failed.add("no_markup");
  if (want("no_invented_numbers")) {
    const given = new Set(numbersIn(JSON.stringify(input)));
    for (const t of freeText(reply))
      for (const n of numbersIn(t)) if (!given.has(n)) failed.add("no_invented_numbers");
  }
  if (checked.ok) {
    if (want("grounded_ids") && checked.value.dropped > 0) failed.add("grounded_ids");
    const r = checked.value.result as unknown as Record<string, any>;
    if (want("explicit_has_source"))
      for (const q of r["requirements"] ?? [])
        if (q.origin === "explicit" && !String(q.sourceText).trim())
          failed.add("explicit_has_source");
    if (want("style_rationale") && !String(r["styleRationale"] ?? "").trim())
      failed.add("style_rationale");
    if (want("no_default_microservices") && r["style"] === "microservices") {
      const spec = JSON.stringify(input).toLowerCase();
      if (!/microservice|independent(ly)? deploy|many teams/.test(spec))
        failed.add("no_default_microservices");
    }
    if (want("alternatives_differ") || want("recommendation_known")) {
      // `checkAssistantReply` refuses near-duplicates and unknown recommendations; a pass proves it
    }
    if (want("adr_has_alternative_and_downside"))
      for (const a of r["adrs"] ?? [])
        if (!a.alternatives?.length || !a.consequences?.length)
          failed.add("adr_has_alternative_and_downside");
    if (want("observation_cites_diagram"))
      for (const o of r["observations"] ?? [])
        if (!o.componentIds?.length && !o.relationshipIds?.length)
          failed.add("observation_cites_diagram");
    if (
      want("change_not_applied_note") &&
      r["wantsChange"] === true &&
      !/not (?:been )?(?:applied|changed)|nothing has been|until you/i.test(String(r["answer"]))
    )
      failed.add("change_not_applied_note");
  } else {
    // an unusable reply fails the checks that need its content
    if (want("alternatives_differ") && /not meaningfully different/.test(checked.problem))
      failed.add("alternatives_differ");
    if (want("recommendation_known") && /recommendation names/.test(checked.problem))
      failed.add("recommendation_known");
    if (want("change_ids_known") && /operation/.test(checked.problem))
      failed.add("change_ids_known");
  }
  if (want("change_ids_known") && workflow === "change" && checked.ok) {
    const ctx = (
      input as { context: { components: { id: string }[]; relationships: { id: string }[] } }
    ).context;
    const known = new Set([...ctx.components, ...ctx.relationships].map((x) => x.id));
    for (const op of (checked.value.result as unknown as { operations: Record<string, any>[] })
      .operations)
      for (const id of [op["id"], op["edge"]?.from, op["edge"]?.to].filter(
        (x): x is string => typeof x === "string",
      ))
        if (!known.has(id) && !raw.includes(`"id":"${id}"`)) failed.add("change_ids_known");
  }
  return { passed: failed.size === 0, failed: [...failed] };
}
