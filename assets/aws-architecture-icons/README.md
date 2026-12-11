# AWS Architecture Icons (vendored, unmodified)

**Owner:** Amazon Web Services, Inc. These files are **not** covered by ArchFlow's MIT licence.

Amazon Web Services, AWS, the Powered by AWS logo, and the AWS icons are trademarks of
Amazon.com, Inc. or its affiliates. ArchFlow is not affiliated with, sponsored by or endorsed by
Amazon Web Services.

## Provenance

| Item            | Value                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Release         | AWS Architecture Icons Release 24-2026.07.31                                                                                                                            |
| Source page     | <https://aws.amazon.com/architecture/icons/> ("Icon package")                                                                                                           |
| Download        | `https://d1.awsstatic.com/onedam/marketing-channels/website/public/shared/architecture-icon-release/Icon-package_07312026.5846e92413caa21490223536cc97f1269e44fa92.zip` |
| Package SHA-256 | `d2d166c453526471749d520e0db022c459abef759d2946cf2dd1d1c992dc6526` (13,988,918 bytes; verified by two independent downloads)                                            |
| Retrieved       | 2026-12-11                                                                                                                                                              |
| Files here      | 144 SVG files, a subset of the package's 1,852 SVGs                                                                                                                     |

`Release-24-2026.07.31/` mirrors the package's own folder structure and file names. Every file is
byte-identical to the file of the same path in the zip (some use CRLF line endings; git keeps
them as binary through `.gitattributes`). The SHA-256 of each file is recorded in
`packages/aws-architecture/src/icon-data.generated.json` and the folder digest in
`licenses/ASSETS.json`. Only the icons that the ArchFlow AWS service catalogue and group styles
use are vendored; the AWS logo variant of the AWS Cloud group icon is deliberately not included.

To update or verify: see `docs/architecture/AWS_ICONS.md`
(`node scripts/aws-icons.mjs --from <dir>` / `--check`, `node scripts/check-assets.mjs`).

## AWS usage rules that apply to these files

From the AWS Architecture Icons page and the toolkit guidance:

- AWS allows customers and partners to use these toolkits and assets to create architecture
  diagrams. ("We allow customers and partners to use these toolkits and assets to create
  architecture diagrams.")
- Do not modify icons: no recolouring, cropping, flipping, rotating, reshaping or resizing out of
  aspect ratio. ArchFlow draws them unmodified and scaled uniformly only.
- Use current icons only; legacy sets must be replaced when AWS releases new ones.
- Always use "AWS" or "Amazon" with the service name, as in the official name.
- Do not use the icons in ArchFlow's own branding, logos or product names, and do not imply
  endorsement by or partnership with AWS.

## Legal status

Commercial redistribution of these files inside the ArchFlow product is **UNRESOLVED**. No AWS
text read grants a third-party product the right to redistribute the icon set, and the AWS Site
Terms licence "does not include any resale or commercial use". This gates production shipping;
see `docs/architecture/AWS_ICONS.md` for the full analysis and the recommended resolution.
