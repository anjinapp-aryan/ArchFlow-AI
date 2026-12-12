# AWS Architecture Icons: licensing decision and gate

Status: **UNRESOLVED. The icons are bundled in the repository and the application build, but must
not be published until redistribution is approved.** Reviewed 2026-12-12. Nothing was deployed.

## 1. The question

ArchFlow AI is a commercial SaaS. The owner decided to bundle the official AWS Architecture Icons
in the application and serve them as static assets through Cloudflare Workers. The question is
whether AWS's terms allow that, as opposed to allowing customers to draw their own diagrams.

## 2. What the terms say

| Source | Text | Reading |
| --- | --- | --- |
| [AWS Architecture Icons page](https://aws.amazon.com/architecture/icons/) | "We allow customers and partners to use these toolkits and assets to create architecture diagrams." | Grants use to create diagrams. It does not mention embedding the icons in software that others use. |
| AWS Site Terms (updated 2025-06-04) | "This license does not include any resale or commercial use of the AWS Site or its contents." | Points the other way for a commercial product, if the icons count as "contents" of the site. |
| [AWS Trademark Guidelines](https://aws.amazon.com/trademark-guidelines/) | Marks must be used unmodified, without implying endorsement, and AWS may require changes or an end to use. | The icons are trademarks; use in a product needs care in either case. |
| Icon package | 1,852 SVGs and PNGs, no licence file. | There is no standalone redistribution licence to rely on. |

A web search on 2026-12-12 found no AWS text that covers bundling the icons in a product. A
secondary site claims the icons are redistributed "unmodified under the AWS Architecture Icons
terms", but that is not AWS's own statement and is not relied on.

**Conclusion.** Permission to create diagrams does not automatically give permission to redistribute
the files inside a commercial application. No written permission exists. The risk is not accepted.

## 3. Decision and gate

1. The icon catalogue interface, legend engine, renderer, editor, exports and tests are built and
   work with the vendored release. This is development and verification use.
2. **No production publication.** `scripts/deploy-web.mjs` now refuses a real deploy (it still
   allows `--dry-run`, which CI uses) while `licenses/ASSETS.json` carries
   `redistribution.status` other than `"approved"` for any asset. The check runs before any build
   or upload. It was run on 2026-12-12 and refused as intended, without calling Wrangler.
   The gate exits with code 3, which the `deploy` job in `.github/workflows/ci.yml` treats as
   "skipped": it emits a warning, publishes nothing, skips the smoke test and stays green. Any
   other non-zero exit still fails the job.
3. To lift the gate, record written AWS permission (or equivalent legal sign-off) in this file,
   then set `redistribution.status` to `"approved"`, with `evidence`, `approvedBy` and `date`, in
   `licenses/ASSETS.json`.
4. The AWS logo variant of the AWS Cloud group icon stays out of the repository.
5. Icons are never modified, so the trademark rule on unmodified use holds.

## 4. Written clarification from AWS

AWS has not been contacted: sending a message to a third party on the owner's behalf needs the
owner's approval. A draft for the owner to send (through AWS Support, the icons page contact or
a legal channel) follows.

> Subject: Permission to bundle the AWS Architecture Icons in a diagramming web application
>
> We are building ArchFlow AI, a browser-based tool that animates request flow through
> architecture diagrams, including AWS architectures. We would like to bundle the unmodified
> official AWS Architecture Icons (Release 24-2026.07.31, service, resource and group icons) as
> static files in our web application, and display them, unmodified, when our users draw or
> import AWS architectures and export them as SVG, PNG and PDF. The application is operated as a
> commercial service. Users do not receive the icon files as a separate download, except as
> embedded in the diagrams they export.
>
> 1. Is bundling and serving the unmodified icons in this way permitted?
> 2. Are exported diagrams that embed the icons permitted?
> 3. What attribution or non-affiliation wording do you require?
> 4. Are there restrictions we should know about (the AWS logo variant, service names)?

## 5. Acceptable alternatives if AWS says no or does not answer

| Option | Cost | Notes |
| --- | --- | --- |
| Original ArchFlow glyph set: a distinct, own-artwork symbol per service, coloured by category, labelled with the official service name | Design work, no licence cost | Not AWS artwork, so no AWS permission is needed (use of AWS service names is still subject to the trademark guidelines). It is a different look from the official one, and it must be a real symbol per service, not a plain box. Not built. |
| Icons rendered only on the user's own machine from a package the user downloads from AWS | None | The owner ruled out local icon uploads. |
| Ask AWS for a partner or licence arrangement | Possibly a fee | Not acceptable under the zero-spending policy unless it is free. |

The original glyph set is the fallback to build if permission is refused. The catalogue interface
(`iconAsset`, `serviceIcon`, `groupIcon`) already isolates the artwork, so swapping the source needs
no change to the renderer, legend or exports.

## 6. Owner actions

1. Send or amend the request in section 4, or confirm the original glyph set as the fallback.
2. Until then, do not run `npm run deploy` without `--dry-run`. The gate will refuse it.
