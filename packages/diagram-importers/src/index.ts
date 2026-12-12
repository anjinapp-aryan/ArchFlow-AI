// Single entry point of the importers. Diagram formats (draw.io, Mermaid, PlantUML) live in
// diagrams.ts, infrastructure formats (Terraform, CloudFormation, Kubernetes, Docker Compose, OpenAPI) in
// infra/; two files so that each family's browser bundle size can be measured on its own.
import type { ImportOptions, ImportResult } from "./common.ts";
import { awsImporter, loadAwsImporter, needsAwsImporter } from "./aws-loader.ts";
import { detectDiagramFormat, importDiagramFormat, type DiagramFormat } from "./diagrams.ts";
import {
  detectInfraFormat,
  importCompose,
  importKubernetes,
  importOpenApi,
  importTerraform,
  type InfraFormat,
} from "./infra/index.ts";

export * from "./diagrams.ts";
export * from "./infra/index.ts";
export {
  awsImporter,
  loadAwsImporter,
  needsAwsImporter,
  type AwsImporter,
  type AwsServiceHint,
} from "./aws-loader.ts";

export type SourceFormat = DiagramFormat | InfraFormat;

/** Guess the format from a file name or, failing that, the content. */
export function detectFormat(text: string, fileName?: string): SourceFormat | undefined {
  const ext = fileName?.toLowerCase().split(".").pop();
  // file extensions of the diagram formats win; then infrastructure (by name and content)
  if (
    ext &&
    ["drawio", "xml", "dio", "svg", "mmd", "mermaid", "puml", "plantuml", "pu", "iuml"].includes(
      ext,
    )
  )
    return detectDiagramFormat(text, fileName);
  return detectInfraFormat(text, fileName) ?? detectDiagramFormat(text, fileName);
}

/** Single entry point for UI and CLI. */
export async function importDiagram(
  text: string,
  format: SourceFormat,
  options: ImportOptions & { page?: number; fileName?: string } = {},
): Promise<ImportResult> {
  // the AWS importer (service catalogue, CloudFormation) is a separate, lazily loaded bundle
  if (needsAwsImporter(format, text)) await loadAwsImporter();
  if (format === "terraform") return importTerraform(text, options);
  if (format === "kubernetes") return importKubernetes(text, options);
  if (format === "compose") return importCompose(text, options);
  if (format === "openapi") return importOpenApi(text, options);
  if (format === "cloudformation") return awsImporter()!.importCloudFormation(text, options);
  return importDiagramFormat(text, format, options);
}
