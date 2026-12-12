// Vendors the official AWS Architecture Icons that ArchFlow needs and checks them.
//
//   node scripts/aws-icons.mjs --from <extracted icon package dir>
//     Copies the selected SVG files UNMODIFIED (byte for byte, original names and folders) into
//     assets/aws-architecture-icons/<release>/, removes files that are no longer selected, and
//     regenerates packages/aws-architecture/src/icon-data.generated.json.
//     <dir> is the folder that contains Architecture-Service-Icons_07312026/,
//     Architecture-Group-Icons_07312026/ and Resource-Icons_07312026/. Its contents are treated
//     as untrusted data: files are only read, checked and copied, never executed.
//
//   node scripts/aws-icons.mjs --check
//     Verifies, without network or the package: every vendored file's SHA-256 and text match the
//     JSON; every SVG passes the safety check; the release folder holds exactly the selected
//     files; the JSON keys equal the selection below; and every icon key referenced by the
//     catalogue (catalog.ts) and group styles (groups.ts) resolves. Exits 1 on any mismatch.
//
// See docs/architecture/AWS_ICONS.md for provenance, update procedure and legal status.

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const RELEASE = "AWS Architecture Icons Release 24-2026.07.31";
export const RELEASE_DIR = "assets/aws-architecture-icons/Release-24-2026.07.31";
export const JSON_PATH = "packages/aws-architecture/src/icon-data.generated.json";
/** Small index of the vendored icon keys (no SVG data) for code that must not bundle the icons. */
export const KEYS_PATH = "packages/aws-architecture/src/icon-keys.generated.json";
export const PACKAGE = {
  url: "https://d1.awsstatic.com/onedam/marketing-channels/website/public/shared/architecture-icon-release/Icon-package_07312026.5846e92413caa21490223536cc97f1269e44fa92.zip",
  sha256: "d2d166c453526471749d520e0db022c459abef759d2946cf2dd1d1c992dc6526",
  bytes: 13988918,
};

const SVC = "Architecture-Service-Icons_07312026";
const RES = "Resource-Icons_07312026";
const GRP = "Architecture-Group-Icons_07312026";
/** Service icon: the 48 folder (whose files declare a 64x64 viewBox). */
const svc = (cat, name) => `${SVC}/Arch_${cat}/48/Arch_${name}_48.svg`;
/** Resource icon (single variant, 48). */
const res = (cat, name) => `${RES}/Res_${cat}/Res_${name}_48.svg`;
/** General resource icon, light-background variant. */
const gen = (name) => `${RES}/Res_General-Icons/Res_48_Light/Res_${name}_48_Light.svg`;
const grp = (name) => `${GRP}/${name}_32.svg`;

/**
 * Icon selection: key -> [kind, path inside the official package]. Keys are stable identifiers
 * used by the catalogue and group styles; a `.dark` suffix marks the package's dark-background
 * variant of the same icon.
 */
export const ICON_SOURCES = {
  // groups (groups.ts) and the corporate data center (on-premises node)
  "group.aws-cloud": ["group", grp("AWS-Cloud")],
  "group.aws-cloud.dark": ["group", `${GRP}/AWS-Cloud_32_Dark.svg`],
  "group.aws-account": ["group", grp("AWS-Account")],
  "group.region": ["group", grp("Region")],
  "group.vpc": ["group", grp("Virtual-private-cloud-VPC")],
  "group.public-subnet": ["group", grp("Public-subnet")],
  "group.private-subnet": ["group", grp("Private-subnet")],
  "group.auto-scaling-group": ["group", grp("Auto-Scaling-group")],
  "group.corporate-data-center": ["group", grp("Corporate-data-center")],

  // general resources
  "resource.general.users": ["resource", gen("Users")],
  "resource.general.user": ["resource", gen("User")],
  "resource.general.client": ["resource", gen("Client")],
  "resource.general.mobile-client": ["resource", gen("Mobile-client")],
  "resource.general.internet": ["resource", gen("Internet")],
  "resource.general.server": ["resource", gen("Server")],

  // compute
  "service.ec2": ["service", svc("Compute", "Amazon-EC2")],
  "service.ec2-auto-scaling": ["service", svc("Compute", "Amazon-EC2-Auto-Scaling")],
  "resource.ec2.elastic-ip": ["resource", res("Compute", "Amazon-EC2_Elastic-IP-Address")],
  "service.lambda": ["service", svc("Compute", "AWS-Lambda")],
  "service.elastic-beanstalk": ["service", svc("Compute", "AWS-Elastic-Beanstalk")],
  "service.lightsail": ["service", svc("Compute", "Amazon-Lightsail")],
  "service.batch": ["service", svc("Compute", "AWS-Batch")],
  "service.app-runner": ["service", svc("Compute", "AWS-App-Runner")],
  "service.outposts": ["service", svc("Compute", "AWS-Outposts-family")],

  // containers
  "service.ecs": ["service", svc("Containers", "Amazon-Elastic-Container-Service")],
  "resource.ecs.service": [
    "resource",
    res("Containers", "Amazon-Elastic-Container-Service_Service"),
  ],
  "resource.ecs.task": ["resource", res("Containers", "Amazon-Elastic-Container-Service_Task")],
  "service.fargate": ["service", svc("Containers", "AWS-Fargate")],
  "service.eks": ["service", svc("Containers", "Amazon-Elastic-Kubernetes-Service")],
  "service.ecr": ["service", svc("Containers", "Amazon-Elastic-Container-Registry")],

  // networking and content delivery
  "service.elb": ["service", svc("Networking-Content-Delivery", "Elastic-Load-Balancing")],
  "resource.elb.alb": [
    "resource",
    res("Networking-Content-Delivery", "Elastic-Load-Balancing_Application-Load-Balancer"),
  ],
  "resource.elb.nlb": [
    "resource",
    res("Networking-Content-Delivery", "Elastic-Load-Balancing_Network-Load-Balancer"),
  ],
  "resource.elb.gwlb": [
    "resource",
    res("Networking-Content-Delivery", "Elastic-Load-Balancing_Gateway-Load-Balancer"),
  ],
  "resource.elb.clb": [
    "resource",
    res("Networking-Content-Delivery", "Elastic-Load-Balancing_Classic-Load-Balancer"),
  ],
  "service.cloudfront": ["service", svc("Networking-Content-Delivery", "Amazon-CloudFront")],
  "service.route53": ["service", svc("Networking-Content-Delivery", "Amazon-Route-53")],
  "service.api-gateway": ["service", svc("Networking-Content-Delivery", "Amazon-API-Gateway")],
  "resource.vpc.nat-gateway": [
    "resource",
    res("Networking-Content-Delivery", "Amazon-VPC_NAT-Gateway"),
  ],
  "resource.vpc.internet-gateway": [
    "resource",
    res("Networking-Content-Delivery", "Amazon-VPC_Internet-Gateway"),
  ],
  "resource.vpc.endpoints": [
    "resource",
    res("Networking-Content-Delivery", "Amazon-VPC_Endpoints"),
  ],
  "service.privatelink": ["service", svc("Networking-Content-Delivery", "AWS-PrivateLink")],
  "resource.vpc.peering": [
    "resource",
    res("Networking-Content-Delivery", "Amazon-VPC_Peering-Connection"),
  ],
  "resource.vpc.vpn-gateway": [
    "resource",
    res("Networking-Content-Delivery", "Amazon-VPC_VPN-Gateway"),
  ],
  "resource.vpc.customer-gateway": [
    "resource",
    res("Networking-Content-Delivery", "Amazon-VPC_Customer-Gateway"),
  ],
  "resource.vpc.flow-logs": [
    "resource",
    res("Networking-Content-Delivery", "Amazon-VPC_Flow-Logs"),
  ],
  "resource.vpc.network-interface": [
    "resource",
    res("Networking-Content-Delivery", "Amazon-VPC_Elastic-Network-Interface"),
  ],
  "service.site-to-site-vpn": [
    "service",
    svc("Networking-Content-Delivery", "AWS-Site-to-Site-VPN"),
  ],
  "service.client-vpn": ["service", svc("Networking-Content-Delivery", "AWS-Client-VPN")],
  "service.direct-connect": ["service", svc("Networking-Content-Delivery", "AWS-Direct-Connect")],
  "service.transit-gateway": ["service", svc("Networking-Content-Delivery", "AWS-Transit-Gateway")],
  "resource.transit-gateway.attachment": [
    "resource",
    res("Networking-Content-Delivery", "AWS-Transit-Gateway_Attachment"),
  ],
  "service.global-accelerator": [
    "service",
    svc("Networking-Content-Delivery", "AWS-Global-Accelerator"),
  ],
  "service.cloud-map": ["service", svc("Networking-Content-Delivery", "AWS-Cloud-Map")],
  "service.vpc-lattice": ["service", svc("Networking-Content-Delivery", "Amazon-VPC-Lattice")],

  // databases
  "service.rds": ["service", svc("Databases", "Amazon-RDS")],
  "service.aurora": ["service", svc("Databases", "Amazon-Aurora")],
  "resource.rds.proxy": ["resource", res("Databases", "Amazon-RDS-Proxy-Instance")],
  "service.dynamodb": ["service", svc("Databases", "Amazon-DynamoDB")],
  "resource.dynamodb.dax": [
    "resource",
    res("Databases", "Amazon-DynamoDB_Amazon-DynamoDB-Accelerator"),
  ],
  "service.elasticache": ["service", svc("Databases", "Amazon-ElastiCache")],
  "service.memorydb": ["service", svc("Databases", "Amazon-MemoryDB")],
  "service.documentdb": ["service", svc("Databases", "Amazon-DocumentDB")],
  "service.neptune": ["service", svc("Databases", "Amazon-Neptune")],
  "service.keyspaces": ["service", svc("Databases", "Amazon-Keyspaces")],
  "service.timestream": ["service", svc("Databases", "Amazon-Timestream")],
  "service.dms": ["service", svc("Databases", "AWS-Database-Migration-Service")],

  // storage
  "service.s3": ["service", svc("Storage", "Amazon-Simple-Storage-Service")],
  "service.s3-glacier": ["service", svc("Storage", "Amazon-Simple-Storage-Service-Glacier")],
  "service.efs": ["service", svc("Storage", "Amazon-EFS")],
  "service.ebs": ["service", svc("Storage", "Amazon-Elastic-Block-Store")],
  "service.fsx": ["service", svc("Storage", "Amazon-FSx")],
  "service.backup": ["service", svc("Storage", "AWS-Backup")],
  "service.storage-gateway": ["service", svc("Storage", "AWS-Storage-Gateway")],

  // application integration
  "service.sqs": ["service", svc("Application-Integration", "Amazon-Simple-Queue-Service")],
  "service.sns": ["service", svc("Application-Integration", "Amazon-Simple-Notification-Service")],
  "service.eventbridge": ["service", svc("Application-Integration", "Amazon-EventBridge")],
  "resource.eventbridge.scheduler": [
    "resource",
    res("Application-Integration", "Amazon-EventBridge_Scheduler"),
  ],
  "resource.eventbridge.pipes": [
    "resource",
    res("Application-Integration", "Amazon-EventBridge_Pipes"),
  ],
  "service.step-functions": ["service", svc("Application-Integration", "AWS-Step-Functions")],
  "service.mq": ["service", svc("Application-Integration", "Amazon-MQ")],
  "service.appsync": ["service", svc("Application-Integration", "AWS-AppSync")],
  "service.appflow": ["service", svc("Application-Integration", "Amazon-AppFlow")],
  "service.mwaa": [
    "service",
    svc("Application-Integration", "Amazon-Managed-Workflows-for-Apache-Airflow"),
  ],
  "service.ses": ["service", svc("Business-Applications", "Amazon-Simple-Email-Service")],

  // analytics
  "service.kinesis": ["service", svc("Analytics", "Amazon-Kinesis-Data-Streams")],
  "service.data-firehose": ["service", svc("Analytics", "Amazon-Data-Firehose")],
  "service.msk": ["service", svc("Analytics", "Amazon-Managed-Streaming-for-Apache-Kafka")],
  "service.managed-flink": ["service", svc("Analytics", "Amazon-Managed-Service-for-Apache-Flink")],
  "service.athena": ["service", svc("Analytics", "Amazon-Athena")],
  "service.glue": ["service", svc("Analytics", "AWS-Glue")],
  "service.emr": ["service", svc("Analytics", "Amazon-EMR")],
  "service.opensearch": ["service", svc("Analytics", "Amazon-OpenSearch-Service")],
  "service.lake-formation": ["service", svc("Analytics", "AWS-Lake-Formation")],
  "service.redshift": ["service", svc("Analytics", "Amazon-Redshift")],

  // artificial intelligence
  "service.sagemaker": ["service", svc("Artificial-Intelligence", "Amazon-SageMaker-AI")],
  "service.bedrock": ["service", svc("Artificial-Intelligence", "Amazon-Bedrock")],
  "service.comprehend": ["service", svc("Artificial-Intelligence", "Amazon-Comprehend")],
  "service.rekognition": ["service", svc("Artificial-Intelligence", "Amazon-Rekognition")],
  "service.textract": ["service", svc("Artificial-Intelligence", "Amazon-Textract")],
  "service.transcribe": ["service", svc("Artificial-Intelligence", "Amazon-Transcribe")],
  "service.translate": ["service", svc("Artificial-Intelligence", "Amazon-Translate")],
  "service.polly": ["service", svc("Artificial-Intelligence", "Amazon-Polly")],
  "service.lex": ["service", svc("Artificial-Intelligence", "Amazon-Lex")],
  "service.kendra": ["service", svc("Artificial-Intelligence", "Amazon-Kendra")],

  // security, identity and compliance
  "service.iam": ["service", svc("Security-Identity", "AWS-Identity-and-Access-Management")],
  "service.iam-identity-center": ["service", svc("Security-Identity", "AWS-IAM-Identity-Center")],
  "service.cognito": ["service", svc("Security-Identity", "Amazon-Cognito")],
  "service.waf": ["service", svc("Security-Identity", "AWS-WAF")],
  "service.shield": ["service", svc("Security-Identity", "AWS-Shield")],
  "service.kms": ["service", svc("Security-Identity", "AWS-Key-Management-Service")],
  "service.secrets-manager": ["service", svc("Security-Identity", "AWS-Secrets-Manager")],
  "service.certificate-manager": ["service", svc("Security-Identity", "AWS-Certificate-Manager")],
  "service.private-ca": ["service", svc("Security-Identity", "AWS-Private-Certificate-Authority")],
  "service.guardduty": ["service", svc("Security-Identity", "Amazon-GuardDuty")],
  "service.security-hub": ["service", svc("Security-Identity", "AWS-Security-Hub")],
  "service.inspector": ["service", svc("Security-Identity", "Amazon-Inspector")],
  "service.macie": ["service", svc("Security-Identity", "Amazon-Macie")],
  "service.network-firewall": ["service", svc("Security-Identity", "AWS-Network-Firewall")],
  "service.firewall-manager": ["service", svc("Security-Identity", "AWS-Firewall-Manager")],
  "service.directory-service": ["service", svc("Security-Identity", "AWS-Directory-Service")],
  "service.cloudhsm": ["service", svc("Security-Identity", "AWS-CloudHSM")],
  "service.detective": ["service", svc("Security-Identity", "Amazon-Detective")],

  // management and governance
  "service.cloudwatch": ["service", svc("Management-Tools", "Amazon-CloudWatch")],
  "resource.cloudwatch.logs": ["resource", res("Management-Governance", "Amazon-CloudWatch_Logs")],
  "service.cloudtrail": ["service", svc("Management-Tools", "AWS-CloudTrail")],
  "service.systems-manager": ["service", svc("Management-Tools", "AWS-Systems-Manager")],
  "resource.systems-manager.parameter-store": [
    "resource",
    res("Management-Governance", "AWS-Systems-Manager_Parameter-Store"),
  ],
  "service.cloudformation": ["service", svc("Management-Tools", "AWS-CloudFormation")],
  "service.config": ["service", svc("Management-Tools", "AWS-Config")],
  "service.organizations": ["service", svc("Management-Tools", "AWS-Organizations")],
  "service.control-tower": ["service", svc("Management-Tools", "AWS-Control-Tower")],
  "service.managed-grafana": ["service", svc("Management-Tools", "Amazon-Managed-Grafana")],
  "service.managed-prometheus": [
    "service",
    svc("Management-Tools", "Amazon-Managed-Service-for-Prometheus"),
  ],
  "service.application-auto-scaling": [
    "service",
    svc("Management-Tools", "AWS-Application-Auto-Scaling"),
  ],
  "service.trusted-advisor": ["service", svc("Management-Tools", "AWS-Trusted-Advisor")],

  // developer tools and front-end
  "service.codepipeline": ["service", svc("Developer-Tools", "AWS-CodePipeline")],
  "service.codebuild": ["service", svc("Developer-Tools", "AWS-CodeBuild")],
  "service.codecommit": ["service", svc("Developer-Tools", "AWS-CodeCommit")],
  "service.codedeploy": ["service", svc("Developer-Tools", "AWS-CodeDeploy")],
  "service.codeartifact": ["service", svc("Developer-Tools", "AWS-CodeArtifact")],
  "service.x-ray": ["service", svc("Developer-Tools", "AWS-X-Ray")],
  "service.fault-injection-service": [
    "service",
    svc("Developer-Tools", "AWS-Fault-Injection-Service"),
  ],
  "service.amplify": ["service", svc("Front-End-Web-Mobile", "AWS-Amplify")],
};

/**
 * Refuses SVG text that could execute, load anything or carry markup beyond plain vector shapes.
 * Returns a list of problems (empty = safe). The official package passes as-is; the check exists
 * so that a future release with unexpected content fails loudly instead of being vendored.
 */
export function svgProblems(text) {
  const problems = [];
  const deny = [
    [/<!DOCTYPE/i, "DOCTYPE"],
    [/<!ENTITY/i, "ENTITY"],
    [/<script\b/i, "script element"],
    [/<style\b/i, "style element"],
    [/<foreignObject\b/i, "foreignObject"],
    [/<image\b/i, "image element"],
    [/<(iframe|embed|object|audio|video|canvas)\b/i, "embedded content"],
    [/<a\b/i, "link element"],
    [/<(animate|animateMotion|animateTransform|set)\b/i, "animation element"],
    [/\son[a-z]+\s*=/i, "event handler attribute"],
    [/javascript:/i, "javascript: URL"],
    [/data:/i, "data: URL"],
    [/@import/i, "CSS import"],
  ];
  for (const [re, what] of deny) if (re.test(text)) problems.push(what);
  for (const m of text.matchAll(/\b(?:xlink:)?href\s*=\s*(["'])(.*?)\1/gi))
    if (!m[2].startsWith("#")) problems.push(`external href ${JSON.stringify(m[2])}`);
  for (const m of text.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gi))
    if (!m[2].startsWith("#")) problems.push(`external url(${m[2]})`);
  if (!/^\s*(<\?xml[^>]*\?>\s*)?<svg\b/.test(text)) problems.push("not an SVG document");
  return problems;
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const posix = (p) => p.split(sep).join("/");

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

/** Icon keys referenced by the catalogue and group styles (string literals `icon: "..."`). */
export function referencedIconKeys() {
  const keys = new Set();
  for (const f of ["catalog.ts", "groups.ts"]) {
    const text = readFileSync(join(root, "packages/aws-architecture/src", f), "utf8");
    for (const m of text.matchAll(/\bicon:\s*"([^"]+)"/g)) keys.add(m[1]);
  }
  return keys;
}

function vendor(fromDir) {
  const src = resolve(fromDir);
  const destRoot = join(root, RELEASE_DIR);
  const icons = {};
  const problems = [];
  const keep = new Set();
  for (const key of Object.keys(ICON_SOURCES).sort()) {
    const [kind, source] = ICON_SOURCES[key];
    const from = join(src, ...source.split("/"));
    if (!existsSync(from)) {
      problems.push(`${key}: missing in package: ${source}`);
      continue;
    }
    const bytes = readFileSync(from);
    const text = bytes.toString("utf8");
    const bad = svgProblems(text);
    if (bad.length > 0) {
      problems.push(`${key}: unsafe SVG (${bad.join(", ")}): ${source}`);
      continue;
    }
    const to = join(destRoot, ...source.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    keep.add(to);
    icons[key] = {
      file: posix(relative(root, to)),
      source,
      sha256: sha256(bytes),
      kind,
      svg: text,
    };
  }
  if (problems.length > 0) {
    for (const p of problems) console.error(p);
    console.error("aws-icons: refused; nothing written to the manifest");
    process.exit(1);
  }
  for (const f of listFiles(destRoot)) if (!keep.has(f)) rmSync(f);
  writeManifest(icons);
  console.log(`aws-icons: vendored ${Object.keys(icons).length} icons into ${RELEASE_DIR}`);
}

function writeManifest(icons) {
  const data = { release: RELEASE, package: PACKAGE, icons };
  writeFileSync(join(root, JSON_PATH), JSON.stringify(data, null, 1) + "\n");
  writeFileSync(join(root, KEYS_PATH), JSON.stringify(Object.keys(icons).sort(), null, 1) + "\n");
}

/** Returns a list of problems; empty when everything matches. */
export function check() {
  const problems = [];
  const jsonFile = join(root, JSON_PATH);
  if (!existsSync(jsonFile)) return [`missing ${JSON_PATH}`];
  const data = JSON.parse(readFileSync(jsonFile, "utf8"));
  if (data.release !== RELEASE) problems.push(`manifest release ${data.release} != ${RELEASE}`);
  if (data.package?.sha256 !== PACKAGE.sha256) problems.push("manifest package sha256 differs");
  const icons = data.icons ?? {};
  const jsonKeys = Object.keys(icons).sort();
  const selected = Object.keys(ICON_SOURCES).sort();
  if (JSON.stringify(jsonKeys) !== JSON.stringify(selected))
    problems.push(
      `manifest keys differ from the selection: missing [${selected.filter((k) => !icons[k]).join(", ")}], extra [${jsonKeys.filter((k) => !ICON_SOURCES[k]).join(", ")}]`,
    );
  const keysFile = join(root, KEYS_PATH);
  if (
    !existsSync(keysFile) ||
    JSON.stringify(JSON.parse(readFileSync(keysFile, "utf8"))) !== JSON.stringify(jsonKeys)
  )
    problems.push(`${KEYS_PATH} is not the sorted key list of the manifest (re-run with --from)`);
  const expectedFiles = new Set();
  for (const [key, entry] of Object.entries(icons)) {
    const sel = ICON_SOURCES[key];
    if (sel && (sel[0] !== entry.kind || sel[1] !== entry.source))
      problems.push(`${key}: kind/source differ from the selection`);
    if (entry.file !== `${RELEASE_DIR}/${entry.source}`)
      problems.push(`${key}: file path ${entry.file} does not mirror the package path`);
    const file = join(root, ...entry.file.split("/"));
    expectedFiles.add(file);
    if (!existsSync(file)) {
      problems.push(`${key}: vendored file missing: ${entry.file}`);
      continue;
    }
    const bytes = readFileSync(file);
    if (sha256(bytes) !== entry.sha256) problems.push(`${key}: sha256 mismatch for ${entry.file}`);
    if (bytes.toString("utf8") !== entry.svg) problems.push(`${key}: svg text differs from file`);
    const bad = svgProblems(entry.svg);
    if (bad.length > 0) problems.push(`${key}: unsafe SVG (${bad.join(", ")})`);
  }
  for (const f of listFiles(join(root, RELEASE_DIR)))
    if (!expectedFiles.has(f))
      problems.push(`unexpected file in release folder: ${posix(relative(root, f))}`);
  const referenced = referencedIconKeys();
  for (const k of referenced)
    if (!icons[k]) problems.push(`icon key referenced but not vendored: ${k}`);
  for (const k of jsonKeys) {
    const base = k.endsWith(".dark") ? k.slice(0, -".dark".length) : k;
    if (!referenced.has(base))
      problems.push(`vendored icon not referenced by catalogue or groups: ${k}`);
  }
  return problems;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const fromAt = args.indexOf("--from");
  if (fromAt >= 0 && args[fromAt + 1]) {
    vendor(args[fromAt + 1]);
    const problems = check();
    if (problems.length > 0) {
      for (const p of problems) console.error(p);
      process.exit(1);
    }
  } else if (args.includes("--check")) {
    const problems = check();
    if (problems.length > 0) {
      for (const p of problems) console.error(p);
      console.error(`aws-icons --check: ${problems.length} problem(s)`);
      process.exit(1);
    }
    console.log(`aws-icons --check: ${Object.keys(ICON_SOURCES).length} icons OK`);
  } else {
    console.error("usage: node scripts/aws-icons.mjs --from <extracted package dir> | --check");
    process.exit(2);
  }
}
