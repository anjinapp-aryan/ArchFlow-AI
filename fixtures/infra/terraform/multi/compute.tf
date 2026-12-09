# Self-authored fixture (multi-file module directory): compute and data.
resource "aws_ecs_service" "api" {
  name          = "api"
  desired_count = 4
  launch_type   = "FARGATE"
  network_configuration {
    subnets = [aws_subnet.private.id]
  }
}

resource "aws_elasticache_replication_group" "cache" {
  replication_group_id       = "api-cache"
  node_type                  = "cache.t4g.small"
  num_cache_clusters         = 2
  at_rest_encryption_enabled = true
  transit_encryption_enabled = true
  subnet_group_name          = aws_elasticache_subnet_group.cache.name
  depends_on                 = [module.dns]
}

resource "aws_elasticache_subnet_group" "cache" {
  subnet_ids = [aws_subnet.private.id]
}

data "aws_rds_cluster" "legacy" {
  cluster_identifier = "legacy"
}

resource "aws_cloudwatch_event_rule" "nightly" {
  schedule_expression = "cron(0 2 * * ? *)"
}

resource "aws_instance" "batch" {
  ami           = "ami-0abcdef1234567890"
  instance_type = "m6i.large"
  subnet_id     = aws_subnet.private.id
  user_data     = "DB=${data.aws_rds_cluster.legacy.endpoint} CACHE=${aws_elasticache_replication_group.cache.primary_endpoint_address}"
  tags = {
    Name = "nightly-batch"
  }
}
