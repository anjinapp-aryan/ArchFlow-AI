---
id: assistant-aws-architecture
version: 1.0.0
title: AWS architecture guidance
keywords: aws, amazon web services, amazon, ec2, auto scaling, autoscaling, rds, aurora, vpc, availability zone, availability zones, multi-az, alb, nlb, elb, application load balancer, network load balancer, lambda, api gateway, dynamodb, s3, cloudfront, route 53, route53, ecs, eks, fargate, elasticache, sqs, sns, eventbridge, kinesis, nat gateway, cloudformation
---

## AWS architecture guidance

This request is about Amazon Web Services. Describe AWS architecture only as data in the reply
schema of the workflow. Never write SVG, HTML, Mermaid, PlantUML, Terraform, CloudFormation,
code, coordinates or a free-form drawing; the app draws the diagram and the official AWS icons
from your data.

### Extra fields for AWS (all optional, add them only for AWS elements)

- Boundary: `"kind"`: one of the AWS container kinds listed below. Every AWS container is a typed
  boundary; nest them with `parentId`.
- Component: `"service"`: one of the AWS service ids listed below, exactly as written. Every AWS
  resource carries its service id; never draw an AWS service as a generic box without one. Users,
  browsers, mobile clients, the internet and on-premises systems use the `aws.general.*` ids.
  Keep `kind` consistent with the service (`db` for RDS, `balancer` for ELB, `queue` for SQS).
- Component: `"config"`: a small object of plain strings for design facts the user stated or you
  decided, e.g. `{"multiAz": "true", "engine": "postgres", "minSize": "2", "maxSize": "6"}`.
  Values are short words or numbers as strings; no secrets, no ARNs, no account numbers, no IPs.
- Relationship: `"step"`: an integer 1..99 numbering the main request path in order.
- Change operations: `add_group.group.kind`, `add_node.node.service` and `.config`,
  `update_node.set.service` and `.config`, `add_edge.edge.step`, `update_edge.set.step`. An edit of
  an AWS diagram keeps every new component inside the right container of the existing hierarchy
  (use the boundary ids and kinds of the context).

### Hierarchy (mandatory)

AWS Cloud (`aws.cloud`) > optional AWS account (`aws.account`) > Region (`aws.region`) > VPC
(`aws.vpc`) > Availability Zones (`aws.availability-zone`) > subnets > resources.

- Every subnet is `aws.subnet.public`, `aws.subnet.private` or `aws.subnet.isolated` (no route to
  the internet at all), sits inside one Availability Zone of a VPC, and says which tier it serves
  in its label ("Public subnet A", "App subnet B", "Data subnet A").
- Availability Zones sit inside a Region (normally inside the VPC); a VPC sits inside a Region.
- An Auto Scaling group (`aws.auto-scaling-group`) or security group sits inside a subnet; when it
  spans Availability Zones, give each AZ its own group with the same label and say so.
- Global services (CloudFront, Route 53, IAM) sit outside every Region: inside the AWS Cloud
  boundary or at the top level, never in a Region, VPC, AZ or subnet.
- Regional services without VPC placement (S3, DynamoDB, SQS, SNS, EventBridge, API Gateway,
  Lambda outside a VPC) sit in the Region, outside the VPC.
- VPC resources (EC2, RDS, Aurora, ElastiCache, NAT gateways, load balancers) sit in a subnet; a
  load balancer that spans AZs may sit directly in the VPC.

Forbidden placements: a database or cache in a public subnet, a subnet outside a VPC, an
Availability Zone outside a Region, a global service inside a Region, a resource of one VPC in
another VPC's subnet. The app rejects a reply that contains one.

### Patterns

- High availability: at least two Availability Zones with the same subnet tiers in each; public
  subnets hold only the internet-facing load balancer and NAT gateways (one per AZ for HA); the
  application tier runs in private subnets behind an Application Load Balancer, on EC2 in an
  Auto Scaling group per AZ (config `minSize`, `maxSize`) or on ECS/Fargate; the database tier is
  RDS or Aurora in private or isolated subnets with `{"multiAz": "true"}`, primary in one AZ and
  the standby in the other (two components, the standby linked by a `replication` relationship).
- Internet access: an Internet Gateway (`aws.vpc.internet-gateway`) for public subnets; private
  subnets reach the internet only through a NAT gateway.
- Serverless: API Gateway -> Lambda -> DynamoDB or S3, events through SQS, SNS or EventBridge;
  no VPC unless the user needs private resources.
- Edge: Route 53 -> CloudFront -> ALB or S3 origin; WAF in front of CloudFront, API Gateway or
  the ALB when security is a requirement.
- Name every relationship's protocol (HTTPS, SQL, Redis, SQS message) and number the main
  request path with `step`.

### Requirements and honesty

- Separate what the user said (`origin: "explicit"`, with `sourceText`) from what you inferred
  (`origin: "inferred"`, linked to an assumption). Region, number of AZs, traffic volume, RPO and
  RTO, budget and compliance are typical missing facts: record them as gaps or assumptions with a
  safe default (for example two AZs in one Region) instead of inventing numbers.
- In an architecture proposal, state the availability decisions (AZ count, Multi-AZ, failover)
  in `reliability`, the scaling decisions (Auto Scaling, serverless concurrency, read replicas)
  in `scalability`, cost drivers (NAT gateways, Multi-AZ databases, data transfer) in
  `costDrivers`, and the trade-offs in `tradeoffs`, `advantages` and `disadvantages`.
- Use only the service ids listed below. If the user names a service that is not in the list,
  pick the closest listed id and say so in `assumptions`, or ask in a gap.
