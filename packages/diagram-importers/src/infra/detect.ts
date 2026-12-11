import type { InfraFormat } from "./graph.ts";

/**
 * Recognise an infrastructure source (Terraform, CloudFormation, Kubernetes, Docker Compose,
 * OpenAPI) from its
 * file name and, failing that, its content. Returns undefined for anything else (draw.io,
 * Mermaid, PlantUML, canonical JSON and plain text are detected by the existing code).
 * Content checks only look at the first 64 KB and never parse the whole file.
 */
export function detectInfraFormat(text: string, fileName?: string): InfraFormat | undefined {
  const name = fileName?.toLowerCase() ?? "";
  if (name.endsWith(".tf") || name.endsWith(".tf.json") || name.endsWith(".tfvars"))
    return "terraform";
  if (/(^|[\\/])(docker-)?compose(\.[\w-]+)?\.ya?ml$/.test(name)) return "compose";
  if (/\.(template|cfn\.(json|ya?ml))$/.test(name)) return "cloudformation";
  const head = text.slice(0, 65_536);
  const t = head.trimStart();
  if (t.startsWith("{")) {
    if (/^\{\s*"openapi"\s*:\s*"3\./.test(t) || /"openapi"\s*:\s*"3\.\d/.test(head))
      return "openapi";
    if (/^\{\s*"(resource|module|provider|data|variable|output|terraform|locals)"\s*:/.test(t))
      return "terraform";
    // ArchFlow's own canonical JSON is never an infrastructure source
    if (/"schema"\s*:\s*"archflow\//.test(head)) return undefined;
    if (
      /"AWSTemplateFormatVersion"\s*:/.test(head) ||
      (/"Resources"\s*:\s*\{/.test(head) && /"Type"\s*:\s*"AWS::/.test(head))
    )
      return "cloudformation";
    // Kubernetes JSON (`kubectl get -o json`): an object or List with apiVersion and kind
    if (/"apiVersion"\s*:\s*"/.test(head) && /"kind"\s*:\s*"/.test(head)) return "kubernetes";
    // Compose JSON: a top-level "services" mapping
    if (/"services"\s*:\s*\{/.test(head)) return "compose";
    return undefined;
  }
  if (
    /^AWSTemplateFormatVersion\s*:/m.test(head) ||
    (/^Resources\s*:\s*$/m.test(head) && /^\s+Type\s*:\s*["']?AWS::/m.test(head))
  )
    return "cloudformation";
  if (/^openapi\s*:\s*["']?3\./m.test(head)) return "openapi";
  if (/^apiVersion\s*:/m.test(head) && /^kind\s*:/m.test(head)) return "kubernetes";
  if (/^services\s*:\s*$/m.test(head) && !/^\s*(flowchart|graph|sequenceDiagram)\b/.test(t))
    return "compose";
  if (
    /^\s*(resource|data|module|provider)\s+"[^"]+"(\s+"[^"]+")?\s*\{/m.test(head) ||
    /^\s*terraform\s*\{/m.test(head)
  )
    return "terraform";
  return undefined;
}
