---
id: aws
version: 1.1.0
title: Amazon Web Services
keywords: aws, alb, elb, nlb, application load balancer, load balancer, target group, target groups, listener rule, listener rules, ecs, eks, ec2, lambda, api gateway, sqs, sns, dynamodb, s3, cloudfront, route 53
---

- **Application Load Balancer (ALB).**
  - A listener (e.g. HTTPS 443) evaluates its rules in priority order, lowest number first.
    The first rule whose conditions match wins. The default rule applies when none match.
  - Conditions are path-pattern, host-header, http-header, http-request-method,
    query-string and source-ip.
  - Actions are forward to a target group, redirect, or fixed-response.
- **Priority-routing questions.**
  - Show at least two rules with different priorities whose conditions overlap, e.g.
    priority 10 `/api/orders/*` and priority 20 `/api/*`, plus the default rule.
  - Use one scenario per rule shown, named after the rule, e.g. `Rule 10 /api/orders/*`,
    `Rule 20 /api/*` and `Default rule`.
  - Each scenario's first label carries a request that this rule wins, e.g. `GET /api/orders/7`
    matches both rules above and priority 10 wins.
  - The ALB step label names the rule, e.g. `rule 10 path /api/*`.
- **Target groups.**
  - The ALB forwards straight to a healthy registered target, using round robin by default.
    Name the target after its service and group, e.g. "Orders Service (orders-tg)".
  - Show health checks only when asked: monitors from "ALB Health Checks" to the targets, with
    the label `GET /health every 30s`.
- **Other services.**
  - API Gateway -> Lambda is a synchronous request.
  - SQS send and receive are `async`.
  - SNS fan-out to subscribers is `async`.
  - DynamoDB and S3 calls are requests (`GetItem`, `PutObject`) with responses.
