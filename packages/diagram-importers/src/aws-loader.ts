import type { AwsServiceEntry } from "@archflow/aws-architecture";
import type { CanonicalNode } from "@archflow/canonical-model";
import type { ImportOptions, ImportResult } from "./common.ts";

/**
 * Lazy loading of the AWS importer bundle.
 *
 * Everything that needs the AWS service catalogue (the CloudFormation importer, the AWS service
 * ids of Terraform resources and of draw.io `mxgraph.aws4.*` shapes) lives in `./aws/index.ts`.
 * The catalogue is large, so the diagram and infrastructure importers never import it
 * statically: they call the hooks below, which are filled in by `loadAwsImporter()` the first
 * time an AWS source is seen. Bundlers turn the dynamic `import()` into a separate chunk that is
 * fetched only then; `node` just loads the module. See `docs/architecture/IMPORTERS.md`.
 *
 * Without the AWS importer loaded, Terraform and draw.io imports still work but their nodes carry
 * no AWS `service` id (and Terraform regional services are not placed in a Region container).
 */

/** What the Terraform importer needs from the AWS catalogue for one resource. */
export type AwsServiceHint = Pick<AwsServiceEntry, "id" | "placement">;

/** The part of the AWS importer bundle the always-loaded importers call into. */
export interface AwsImporter {
  /** AWS service of a Terraform resource type (refined by a few literal attributes). */
  serviceForTerraform(
    type: string,
    attrs: {
      load_balancer_type?: string | undefined;
      engine?: string | undefined;
      launch_type?: string | undefined;
    },
  ): AwsServiceHint | undefined;
  /** Whether an AWS Terraform resource type is plumbing (IAM, routing, listeners, ...) and not drawn. */
  isPlumbing(type: string): boolean;
  /** Component kind of a draw.io AWS4 icon key such as `aws4.rds`. */
  kindForDrawioIcon(key: string): CanonicalNode["kind"] | undefined;
  /** AWS service id of a draw.io icon key such as `aws4.rds` (`aws.rds`). */
  serviceForDrawioIcon(key: string): string | undefined;
  /** CloudFormation importer (synchronous, like the other importers). */
  importCloudFormation(text: string, options?: ImportOptions & { fileName?: string }): ImportResult;
}

let loaded: AwsImporter | undefined;
let pending: Promise<AwsImporter> | undefined;

/** The AWS importer if it has been loaded; undefined before the first `loadAwsImporter()`. */
export const awsImporter = (): AwsImporter | undefined => loaded;

/**
 * Load the AWS importer bundle (once). Safe to call concurrently and repeatedly; rejects only if
 * the chunk cannot be fetched, in which case a later call tries again.
 */
export const loadAwsImporter = (): Promise<AwsImporter> =>
  (pending ??= import("./aws/index.ts").then(
    (m) => (loaded = m.AWS_IMPORTER),
    (e: unknown) => {
      pending = undefined;
      throw e;
    },
  ));

/**
 * Whether importing `text` as `format` needs the AWS importer before the synchronous importers
 * run: CloudFormation always, Terraform when it names AWS resources or the AWS provider.
 * (draw.io loads it itself once it has read the, possibly compressed, diagram.)
 */
export const needsAwsImporter = (format: string, text: string): boolean =>
  format === "cloudformation" || (format === "terraform" && /aws_|"aws"/.test(text));
