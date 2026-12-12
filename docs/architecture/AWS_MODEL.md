# AWS model: hierarchy, checks and layout

Package `@archflow/aws-architecture` (`hierarchy.ts`, `validate.ts`, `layout.ts`, `fixtures.ts`). Pure and deterministic:
no DOM, network, clock or randomness.

## Hierarchy

`AWS Cloud > Account > Region > VPC > Availability Zone > public/private/isolated subnet > Auto Scaling group / security group`.
Allowed parents of each typed group are `AWS_GROUP_PARENTS` (`groups.ts`). Groups without `kind` and `aws.generic` groups are
transparent: checks look through them to the nearest typed ancestor. `createAwsHierarchy(doc)` offers cycle-safe queries
(`typedChain`, `nearestTyped`, `availabilityZoneOf`, `vpcOf`, `regionOf`, `subnetTier`, `children`, `descendantNodes`).
Subnet tier: public kind = `public`; isolated kind = `data`; private = `data` if its label mentions data/db/database/storage/cache or
all its nodes are db/cache, else `app`.

## Checks: `validateAwsHierarchy(doc, options?)`

Never throws; codes only from `AWS_ERROR_CODES` / `AWS_WARNING_CODES`; paths are JSON pointers.

| Code | Severity | Path | Meaning |
|---|---|---|---|
| `aws.unknown_service` | error | `/diagram/nodes/i/service` | id not in the catalogue |
| `aws.unknown_icon` | error | same | catalogue entry whose icon key does not resolve |
| `aws.group_bad_parent` | error | `/diagram/groups/i/parentId` | nearest typed ancestor not allowed |
| `aws.subnet_outside_vpc`, `aws.az_outside_region`, `aws.vpc_outside_region` | error | same | specialised forms, used instead of the generic code |
| `aws.service_bad_parent` | warning | node `service` | nearest placement container not in the service's `parents` |
| `aws.vpc_service_outside_vpc` | warning | node `service` | placement `vpc`, no VPC above |
| `aws.global_service_in_region` | warning | node `service` | placement `global`, inside a Region |
| `aws.regional_service_in_subnet` | warning | node `service` | placement `regional`, inside a subnet |
| `aws.single_az` | warning | `/diagram/groups/i` | VPC with AZ groups whose subnets are all in one AZ |
| `aws.typed_group_without_frame` | warning | `/diagram/groups/i/frame` | typed group without frame |

Placement semantics: security groups and network ACLs describe membership, so a service inside one is judged by the container
above it. When a placement warning was reported for a node, `aws.service_bad_parent` is not added (one warning per node).
`options.lookupService` / `options.hasIcon` replace the catalogue and icon lookups (tests).

## Layout: `layoutAws(doc, { keep? })`

Returns a new document with frames for all groups, positions for all nodes and orthogonal waypoints for all connectors. The
result depends only on structure, not on existing geometry, so it is idempotent. Service nodes become `AWS_TILE` (120 x 96:
48 px icon above a two-line 12 px label); nodes without `service` keep their size. Constants are in `AWS_LAYOUT`
(24 px padding, 40 px header band, 80 px column gap, 40 px row gap).

Algorithm:

1. Ranks: longest path over connectors (cycles broken by depth-first order; `response` and `monitoring` connectors ignored).
2. A group's size is measured bottom-up, then frames are assigned top-down. Children always lie inside the parent, below the header.
3. Container with AZ children: AZs are equal-width columns side by side. Subnets are rows keyed by tier (public, app, data) and
   position within the tier; the same row has the same y and height in every AZ. Other children (load balancers spanning AZs,
   internet gateway) go into bands above, between or below the rows, chosen from the rows of their connected nodes; bands between
   rows are centred on the block, straddling the AZ columns.
4. Other containers: flow columns by rank (left to right), ordered by barycentre, each item vertically aligned to its
   predecessors (least squares with minimum gaps). In a container with a VPC, every other item goes to one column before or after the VPC.
   A node alone in its column then lines up with the middle of its successors (else predecessors), even across containers.
5. Containers holding only nodes of one rank use a grid (replicas in an Auto Scaling group sit in a row).
6. Global services and actors outside the Region fall out of rank: they are left of the Region column.
7. Connectors: for each, a shape among straight/Z (through a channel), L and U (detour) is chosen by cost: node crossings,
   length, bends, ends across the flow axis (top to bottom in AZ blocks, else left to right) and mixing in/out on one side.
   Ends on a node side are spread (straight when aligned). Channels avoid shared tracks and group borders. First and last waypoints
   are axis-aligned with the node side, so the renderer derives exact side ports; no anchors are written.

`keep`: ids of nodes, groups and edges whose geometry stays. Others are laid out normally, moved with their nearest kept container,
shifted to a free spot if they overlap a kept node, and every frame grows (never shrinks) to contain its children.

Limits: waypoints at most 2 per connector (limit 32); at most 500 nodes (stack height must stay under the 100 000 coordinate limit);
connector crossings between connectors are not minimised, only node crossings; edge labels are not placed; membership
overlays (an ASG spanning AZs) are not modelled because a group has one parent.

## Fixtures

`fixtures.ts` builds golden fixtures A-E (`buildAwsFixture`), mirrored in `fixtures/aws/` (see its README).
