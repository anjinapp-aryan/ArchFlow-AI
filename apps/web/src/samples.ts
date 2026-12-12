import benchText from "../../../fixtures/benchmark/order-flow.txt";
import benchSentences from "../../../fixtures/benchmark/order-flow.sentences.txt";
import benchMermaid from "../../../fixtures/benchmark/order-flow.mmd";
import sequence from "../../../fixtures/diagrams/15-sequence-rich.mmd";
import drawioReal from "../../../fixtures/diagrams/13-drawio-realworld.drawio";
import drawioOrder from "../../../fixtures/diagrams/10-order-flow.drawio";
import mermaidSyntax from "../../../fixtures/diagrams/14-mermaid-syntax.mmd";
import pumlComponent from "../../../fixtures/diagrams/16-plantuml-component.puml";
import pumlSequence from "../../../fixtures/diagrams/17-plantuml-sequence.puml";
import awsAlb from "../../../fixtures/regression/aws-alb.txt";
import canonical from "../../../fixtures/scenarios/order-flow.canonical.json";
import {
  AWS_FIXTURE_IDS,
  AWS_FIXTURE_TITLES,
  buildAwsFixture,
  withAwsStory,
} from "@archflow/aws-architecture";
import type { SourceKind, UserScenarioOptions } from "./pipeline.ts";

export interface Sample {
  id: string;
  title: string;
  kind: SourceKind;
  text: string;
  options?: UserScenarioOptions;
  /** File name recorded as provenance by infrastructure imports. */
  fileName?: string;
  /** One line for the example gallery: what the animation shows. */
  blurb: string;
}

// --- Phase 4: infrastructure and API sources (small, self-authored) ---------------------------

const TERRAFORM = `# Web shop on AWS: load balancer, app servers, database, cache and a job queue
resource "aws_vpc" "main" {
  cidr_block = "10.0.0.0/16"
}

resource "aws_subnet" "private" {
  vpc_id     = aws_vpc.main.id
  cidr_block = "10.0.1.0/24"
}

resource "aws_security_group" "web" {
  vpc_id = aws_vpc.main.id
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_lb" "web" {
  name               = "shop-alb"
  load_balancer_type = "application"
  internal           = false
  security_groups    = [aws_security_group.web.id]
  subnets            = [aws_subnet.private.id]
}

resource "aws_lb_target_group" "app" {
  name     = "shop-app"
  port     = 8080
  protocol = "HTTP"
  vpc_id   = aws_vpc.main.id
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.web.arn
  port              = 443
  protocol          = "HTTPS"
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.app.arn
  }
}

resource "aws_instance" "app" {
  ami           = "ami-0123456789abcdef0"
  instance_type = "t3.small"
  subnet_id     = aws_subnet.private.id
  user_data = join(",", [
    aws_db_instance.orders.address,
    aws_elasticache_cluster.sessions.cache_nodes[0].address,
    aws_sqs_queue.jobs.url,
  ])
}

resource "aws_lb_target_group_attachment" "app" {
  target_group_arn = aws_lb_target_group.app.arn
  target_id        = aws_instance.app.id
}

resource "aws_db_instance" "orders" {
  engine              = "postgres"
  instance_class      = "db.t3.micro"
  db_subnet_group_name = "private"
  multi_az            = false
  storage_encrypted   = true
}

resource "aws_elasticache_cluster" "sessions" {
  cluster_id = "sessions"
  engine     = "redis"
  node_type  = "cache.t3.micro"
}

resource "aws_sqs_queue" "jobs" {
  name = "shop-jobs"
}
`;

const KUBERNETES = `# Orders service on Kubernetes: ingress, two deployments, a database and a cache
apiVersion: v1
kind: Namespace
metadata:
  name: shop
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web
  namespace: shop
spec:
  rules:
    - host: shop.example.com
      http:
        paths:
          - path: /api
            pathType: Prefix
            backend:
              service:
                name: orders
                port:
                  number: 80
          - path: /
            pathType: Prefix
            backend:
              service:
                name: frontend
                port:
                  number: 80
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: frontend
  namespace: shop
spec:
  replicas: 2
  selector:
    matchLabels:
      app: frontend
  template:
    metadata:
      labels:
        app: frontend
    spec:
      containers:
        - name: web
          image: example/frontend:1.4
          env:
            - name: ORDERS_URL
              value: http://orders
---
apiVersion: v1
kind: Service
metadata:
  name: frontend
  namespace: shop
spec:
  selector:
    app: frontend
  ports:
    - port: 80
      targetPort: 8080
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders
  namespace: shop
spec:
  replicas: 3
  selector:
    matchLabels:
      app: orders
  template:
    metadata:
      labels:
        app: orders
    spec:
      containers:
        - name: orders
          image: example/orders:2.1
          env:
            - name: DATABASE_HOST
              value: postgres
            - name: REDIS_HOST
              value: redis
          readinessProbe:
            httpGet:
              path: /health
              port: 8080
---
apiVersion: v1
kind: Service
metadata:
  name: orders
  namespace: shop
spec:
  selector:
    app: orders
  ports:
    - port: 80
      targetPort: 8080
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: postgres
  namespace: shop
spec:
  serviceName: postgres
  replicas: 1
  selector:
    matchLabels:
      app: postgres
  template:
    metadata:
      labels:
        app: postgres
    spec:
      containers:
        - name: postgres
          image: postgres:16
---
apiVersion: v1
kind: Service
metadata:
  name: postgres
  namespace: shop
spec:
  selector:
    app: postgres
  ports:
    - port: 5432
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: redis
  namespace: shop
spec:
  replicas: 1
  selector:
    matchLabels:
      app: redis
  template:
    metadata:
      labels:
        app: redis
    spec:
      containers:
        - name: redis
          image: redis:7
---
apiVersion: v1
kind: Service
metadata:
  name: redis
  namespace: shop
spec:
  selector:
    app: redis
  ports:
    - port: 6379
`;

const COMPOSE = `# Blog platform: proxy, web app, API, worker, database, cache and a message broker
services:
  proxy:
    image: nginx:1.27
    ports:
      - "80:80"
    depends_on:
      - web
      - api
    networks: [frontend]
  web:
    image: example/blog-web:1.0
    depends_on:
      - api
    networks: [frontend, backend]
  api:
    image: example/blog-api:1.0
    environment:
      DATABASE_URL: postgres://db:5432/blog
      REDIS_URL: redis://cache:6379
      AMQP_URL: amqp://broker:5672
    depends_on:
      - db
      - cache
      - broker
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost:8080/health"]
    networks: [frontend, backend]
  worker:
    image: example/blog-worker:1.0
    depends_on:
      - broker
      - db
    networks: [backend]
  db:
    image: postgres:16
    volumes:
      - db-data:/var/lib/postgresql/data
    networks: [backend]
  cache:
    image: redis:7
    networks: [backend]
  broker:
    image: rabbitmq:3.13
    networks: [backend]
networks:
  frontend: {}
  backend: {}
volumes:
  db-data: {}
`;

const OPENAPI = `openapi: 3.0.3
info:
  title: Orders API
  version: 1.2.0
  description: Create and track orders.
servers:
  - url: https://api.shop.example.com/v1
security:
  - bearer: []
tags:
  - name: orders
  - name: payments
paths:
  /orders:
    get:
      tags: [orders]
      summary: List orders
      operationId: listOrders
      responses:
        "200":
          description: Orders
          content:
            application/json:
              schema:
                type: array
                items:
                  $ref: "#/components/schemas/Order"
    post:
      tags: [orders]
      summary: Create an order
      operationId: createOrder
      requestBody:
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/Order"
      responses:
        "201":
          description: Created
  /orders/{id}:
    get:
      tags: [orders]
      summary: Get one order
      operationId: getOrder
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        "200":
          description: The order
  /payments:
    post:
      tags: [payments]
      summary: Pay for an order
      operationId: createPayment
      responses:
        "202":
          description: Accepted
components:
  securitySchemes:
    bearer:
      type: http
      scheme: bearer
  schemas:
    Order:
      type: object
      properties:
        id:
          type: string
        total:
          type: number
`;

/** The golden AWS fixtures A-E as examples, in the light look of the AWS reference diagrams. */
const AWS_SAMPLES: Sample[] = AWS_FIXTURE_IDS.map((id) => ({
  id: `aws-${id.toLowerCase()}`,
  title: `AWS ${id} — ${AWS_FIXTURE_TITLES[id]}`,
  kind: "json" as const,
  text: JSON.stringify(
    { ...withAwsStory(buildAwsFixture(id)), presentation: { theme: "light" as const } },
    null,
    2,
  ),
  blurb: "Typed AWS containers and official service icons, with numbered request steps.",
}));

export const SAMPLES: Sample[] = [
  {
    id: "bench-text",
    title: "Order flow — text description",
    kind: "text",
    text: benchText,
    blurb: "API gateway, Kafka events, two consumers and a database timeout with a retry.",
  },
  {
    id: "bench-sentences",
    title: "Order flow — plain English",
    kind: "text",
    text: benchSentences,
    blurb: "The same order flow written as ordinary sentences.",
  },
  {
    id: "bench-mermaid",
    title: "Order flow — Mermaid flowchart (+ injected timeout)",
    kind: "mermaid",
    text: benchMermaid,
    options: { failure: { from: "Consumer 1", to: "PostgreSQL", mode: "timeout", retries: 1 } },
    blurb: "A Mermaid flowchart with a failure injected from the Scenario tab.",
  },
  {
    id: "aws-alb",
    title: "AWS load balancer + health checks — text",
    kind: "text",
    text: awsAlb,
    blurb:
      "ALB listener rules pick one target group; health checks find an unhealthy target and route around it.",
  },
  {
    id: "sequence",
    title: "Checkout — Mermaid sequence diagram",
    kind: "mermaid",
    text: sequence,
    blurb: "Requests, responses and parallel calls taken from a sequence diagram.",
  },
  {
    id: "mermaid-syntax",
    title: "Checkout platform — Mermaid with subgraphs",
    kind: "mermaid",
    text: mermaidSyntax,
    blurb: "Subgraphs, node shapes and labelled connectors in Mermaid.",
  },
  {
    id: "drawio-order",
    title: "Microservices — draw.io",
    kind: "drawio",
    text: drawioOrder,
    blurb: "A draw.io microservices diagram animated with its original geometry.",
  },
  {
    id: "drawio-real",
    title: "Web app + VPC — draw.io export",
    kind: "drawio",
    text: drawioReal,
    blurb: "A real-world draw.io export with containers and nested groups.",
  },
  {
    id: "puml-component",
    title: "Shop platform — PlantUML component diagram",
    kind: "plantuml",
    text: pumlComponent,
    blurb: "Components, interfaces and connectors from PlantUML.",
  },
  {
    id: "puml-sequence",
    title: "Checkout — PlantUML sequence diagram",
    kind: "plantuml",
    text: pumlSequence,
    blurb: "A PlantUML sequence diagram played as request and response traffic.",
  },
  {
    id: "canonical",
    title: "Hand-authored scenario — ArchFlow JSON",
    kind: "json",
    text: JSON.stringify(canonical, null, 2),
    blurb: "A canonical ArchFlow document with a hand-written scenario.",
  },
  {
    id: "terraform",
    title: "Web shop on AWS — Terraform",
    kind: "terraform",
    text: TERRAFORM,
    fileName: "main.tf",
    blurb: "Load balancer, app server, database, cache and queue read from Terraform resources.",
  },
  {
    id: "kubernetes",
    title: "Orders service — Kubernetes manifests",
    kind: "kubernetes",
    text: KUBERNETES,
    fileName: "shop.yaml",
    blurb: "Ingress, deployments, services and a stateful database in one namespace.",
  },
  {
    id: "compose",
    title: "Blog platform — Docker Compose",
    kind: "compose",
    text: COMPOSE,
    fileName: "compose.yaml",
    blurb: "Proxy, web, API, worker, database, cache and broker on two networks.",
  },
  {
    id: "openapi",
    title: "Orders API — OpenAPI",
    kind: "openapi",
    text: OPENAPI,
    fileName: "orders-api.yaml",
    blurb: "Clients, API operations grouped by tag, and the security they require.",
  },
  ...AWS_SAMPLES,
];
