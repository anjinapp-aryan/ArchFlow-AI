# Self-authored fixture (multi-file module directory): networking.
resource "aws_vpc" "core" {
  cidr_block = "172.16.0.0/16"
}

resource "aws_subnet" "private" {
  vpc_id     = aws_vpc.core.id
  cidr_block = "172.16.1.0/24"
}

module "dns" {
  source  = "terraform-aws-modules/route53/aws"
  version = "2.10.0"
  zone    = "example.internal"
}
