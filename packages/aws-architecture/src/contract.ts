/**
 * Service ids every module may rely on (fixtures, prompts, importers, rules). The catalogue must
 * contain at least these; a unit test enforces it. Adding ids is free; renaming one is a breaking
 * change for stored documents.
 */
export const REQUIRED_SERVICE_IDS = [
  // compute
  "aws.ec2",
  "aws.ec2-auto-scaling",
  "aws.lambda",
  "aws.elastic-beanstalk",
  // containers
  "aws.ecs",
  "aws.fargate",
  "aws.eks",
  "aws.ecr",
  // networking and content delivery
  "aws.elb",
  "aws.elb.alb",
  "aws.elb.nlb",
  "aws.cloudfront",
  "aws.route53",
  "aws.api-gateway",
  "aws.vpc.nat-gateway",
  "aws.vpc.internet-gateway",
  "aws.vpc.endpoint",
  "aws.direct-connect",
  "aws.transit-gateway",
  // databases
  "aws.rds",
  "aws.aurora",
  "aws.dynamodb",
  "aws.elasticache",
  "aws.redshift",
  // storage
  "aws.s3",
  "aws.efs",
  "aws.ebs",
  "aws.backup",
  // application integration
  "aws.sqs",
  "aws.sns",
  "aws.eventbridge",
  "aws.step-functions",
  "aws.kinesis",
  "aws.mq",
  // security, identity
  "aws.iam",
  "aws.cognito",
  "aws.waf",
  "aws.shield",
  "aws.kms",
  "aws.secrets-manager",
  "aws.certificate-manager",
  // management
  "aws.cloudwatch",
  "aws.cloudtrail",
  "aws.systems-manager",
  // general (Resource-Icons General)
  "aws.general.users",
  "aws.general.client",
  "aws.general.internet",
  "aws.general.mobile-client",
  "aws.general.on-premises",
] as const;
export type RequiredServiceId = (typeof REQUIRED_SERVICE_IDS)[number];

/** AWS issue codes. Errors block rendering; warnings never do. */
export const AWS_ERROR_CODES = [
  "aws.unknown_service",
  "aws.group_bad_parent",
  "aws.subnet_outside_vpc",
  "aws.az_outside_region",
  "aws.vpc_outside_region",
  "aws.unknown_icon",
] as const;
export const AWS_WARNING_CODES = [
  "aws.service_bad_parent",
  "aws.vpc_service_outside_vpc",
  "aws.global_service_in_region",
  "aws.regional_service_in_subnet",
  "aws.single_az",
  "aws.typed_group_without_frame",
] as const;
