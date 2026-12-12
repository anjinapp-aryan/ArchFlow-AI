import { serviceForTerraform } from "@archflow/aws-architecture/catalog";
import type { AwsImporter } from "../aws-loader.ts";
import { importCloudFormation } from "./cloudformation.ts";
import { isAwsPlumbing } from "./terraform-plumbing.ts";
import { AWS4_SERVICE_IDS, aws4Kind } from "./drawio-icons.ts";

/**
 * The AWS importer bundle: loaded lazily by `loadAwsImporter()` (see `../aws-loader.ts`) and
 * also exported as `@archflow/diagram-importers/aws` for code that wants the CloudFormation
 * importer directly (tests, scripts). Holds the AWS service catalogue, the CloudFormation
 * importer, the Terraform resource -> service mapping and the draw.io AWS4 icon table; nothing
 * of it is imported by the always-loaded importers.
 */
export {
  CFN_INTRINSIC_TAGS,
  CLOUDFORMATION_LIMITS,
  importCloudFormation,
  type CloudFormationOptions,
} from "./cloudformation.ts";
export { AWS4_SERVICE_IDS } from "./drawio-icons.ts";

export const AWS_IMPORTER: AwsImporter = {
  serviceForTerraform: (type, attrs) => serviceForTerraform(type, attrs),
  isPlumbing: isAwsPlumbing,
  kindForDrawioIcon: aws4Kind,
  serviceForDrawioIcon: (key) => AWS4_SERVICE_IDS.get(key),
  importCloudFormation,
};
