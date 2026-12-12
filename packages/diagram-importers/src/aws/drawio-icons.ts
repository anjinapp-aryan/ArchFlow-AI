import type { CanonicalNode } from "@archflow/canonical-model";

type NodeKind = CanonicalNode["kind"];

/**
 * draw.io AWS4 icon names -> AWS service id, as `name` (id `aws.<name with _ as ->`) or
 * `name:id` (id `aws.<id>`). Only ids the AWS catalogue guarantees (`REQUIRED_SERVICE_IDS`,
 * checked by a unit test) are used.
 */
const AWS4_SERVICES = new Map(
  (
    "ec2 instance:ec2 instances:ec2 lambda lambda_function:lambda ecs elastic_container_service:ecs " +
    "eks elastic_kubernetes_service:eks ecr elastic_container_registry:ecr fargate elastic_beanstalk " +
    "ec2_auto_scaling auto_scaling2:ec2-auto-scaling elastic_load_balancing:elb classic_load_balancer:elb " +
    "application_load_balancer:elb.alb network_load_balancer:elb.nlb cloudfront route_53:route53 " +
    "api_gateway nat_gateway:vpc.nat-gateway internet_gateway:vpc.internet-gateway endpoints:vpc.endpoint " +
    "direct_connect transit_gateway rds rds_instance:rds aurora aurora_instance:aurora dynamodb " +
    "elasticache elasticache_for_redis:elasticache elasticache_for_memcached:elasticache " +
    "elasticache_for_valkey:elasticache redshift s3 simple_storage_service:s3 elastic_file_system:efs " +
    "elastic_block_store:ebs backup sqs sns eventbridge step_functions kinesis kinesis_data_streams:kinesis " +
    "mq identity_and_access_management:iam cognito waf shield key_management_service:kms secrets_manager " +
    "certificate_manager cloudwatch cloudwatch_2:cloudwatch cloudtrail systems_manager " +
    "users:general.users user:general.users client:general.client mobile_client:general.mobile-client " +
    "internet:general.internet internet_alt1:general.internet internet_alt2:general.internet " +
    "traditional_server:general.on-premises corporate_data_center:general.on-premises"
  )
    .split(" ")
    .map((e): [string, string] => {
      const [name, id] = e.split(":") as [string, string | undefined];
      return [`aws4.${name}`, `aws.${id ?? name.replace(/_/g, "-")}`];
    }),
);

/** The draw.io AWS4 icon table (for tests). */
export const AWS4_SERVICE_IDS: ReadonlyMap<string, string> = AWS4_SERVICES;

/**
 * draw.io AWS4 icon names -> kind, as `"aws4 <kind>": "<name> <name> ..."`. Names verified in the
 * draw.io shape library (`Sidebar-AWS4.js`, jgraph/drawio 44dc33fb1ec64c9675b4346e667191a4e0de24de,
 * Apache-2.0; names only, see THIRD_PARTY_NOTICES.md). Only icons that unambiguously denote one
 * canonical kind are listed; network gateways (NAT, internet, transit, VPN) are not API gateways.
 * The other providers' tables stay in `kinds.ts`.
 */
const AWS4_KIND_TABLE: Readonly<Record<string, string>> = {
  "aws4 queue":
    "sqs sns mq mq_broker queue eventbridge eventbridge_custom_event_bus_resource eventbridge_default_event_bus_resource eventbridge_saas_partner_event_bus_resource kinesis kinesis_data_streams kinesis_data_firehose managed_streaming_for_kafka",
  "aws4 cache":
    "elasticache elasticache_for_memcached elasticache_for_redis elasticache_for_valkey cache_node memorydb_for_redis dynamodb_dax",
  "aws4 db":
    "rds rds_instance rds_mariadb_instance rds_mysql_instance rds_postgresql_instance rds_oracle_instance rds_sql_server_instance rds_multi_az rds_multi_az_db_cluster aurora aurora_instance dynamodb documentdb_with_mongodb_compatibility documentdb_elastic_clusters neptune keyspaces redshift database generic_database oracle_database_at_aws",
  "aws4 gateway": "api_gateway",
  "aws4 balancer":
    "application_load_balancer network_load_balancer classic_load_balancer gateway_load_balancer elastic_load_balancing",
};

const AWS4_KINDS: ReadonlyMap<string, NodeKind> = new Map(
  Object.entries(AWS4_KIND_TABLE).flatMap(([key, list]) => {
    const kind = key.split(" ")[1] as NodeKind;
    return list.split(" ").map((name): [string, NodeKind] => [`aws4.${name}`, kind]);
  }),
);

/** Kind of a draw.io AWS4 icon key (`aws4.rds`), if it denotes one. */
export const aws4Kind = (key: string): NodeKind | undefined => AWS4_KINDS.get(key);
