/**
 * Page-side bundle of the AWS browser test (built with esbuild by aws-render.browser.test.ts):
 * the real engine host, painter, AWS layers and image exports, driven by `globalThis.AwsTest`.
 */
import { BrowserText, EngineHost, paintFrame, type EngineFactory } from "@archflow/engine-host";
import type { CanonicalDocument } from "@archflow/canonical-model";
import {
  awsMode,
  awsUnderlay,
  canvasMeasure,
  createAwsScene,
  legendLayoutFor,
  paintAwsOverlay,
  type AwsStyleChoice,
} from "../src/aws-render.ts";
import { contentBounds } from "../src/framing.ts";
import { exportPng, exportSvg } from "../src/export-image.ts";
import { portMarkerKeys } from "@archflow/engine-host";

interface RenderResult {
  png: string;
  width: number;
  height: number;
  bounds: [number, number, number, number];
  mode: string;
  /** Icon draws (destination boxes in canvas px) by asset kind. */
  draws: { x: number; y: number; w: number; h: number }[];
  /** Container stroke colours drawn (lower-case hex). */
  strokes: string[];
  tiles: { id: string; iconBox: number[]; lines: number[][]; label: string[] }[];
  containers: { id: string; kind: string; frame: number[]; label: number[] }[];
  badges: { x: number; y: number; r: number }[];
  missingIcons: string[];
  /** Mapping world -> canvas px. */
  map: { k: number; ox: number; oy: number };
}

async function setup(engineJson: string): Promise<{ host: EngineHost; text: BrowserText }> {
  const g = globalThis as unknown as { AdPlayerEngine: EngineFactory };
  const text = new BrowserText(document.createElement("canvas").getContext("2d")!);
  const host = await EngineHost.create(g.AdPlayerEngine, text.measure);
  const r = host.load(engineJson);
  if (!r.ok) throw new Error(r.error);
  await document.fonts.ready;
  return { host, text };
}

async function render(
  docJson: string,
  engineJson: string,
  t: number,
  width: number,
  height: number,
  choice: AwsStyleChoice,
  withLegend = false,
): Promise<RenderResult> {
  const doc = JSON.parse(docJson) as CanonicalDocument;
  const { host, text } = await setup(engineJson);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  const scene = createAwsScene(doc, canvasMeasure(ctx))!;
  await scene.ready;
  const info = host.loaded!;
  const background = info.background || "#0a111f";
  const mode = awsMode(background, choice);
  const view = withLegend ? { compact: "auto" as const } : undefined;
  const bounds = contentBounds(info.bounds, scene, view);
  // instrument the draws that matter
  const draws: RenderResult["draws"] = [];
  const strokes: string[] = [];
  const realDraw = ctx.drawImage.bind(ctx) as (...a: unknown[]) => void;
  (ctx as unknown as { drawImage: (...a: unknown[]) => void }).drawImage = (...a: unknown[]) => {
    const m = ctx.getTransform();
    const [x, y, w, h] = a.slice(1, 5) as number[];
    draws.push({ x: m.a * x! + m.e, y: m.d * y! + m.f, w: m.a * w!, h: m.d * h! });
    realDraw(...a);
  };
  const realStrokeRect = ctx.strokeRect.bind(ctx);
  ctx.strokeRect = (x: number, y: number, w: number, h: number) => {
    strokes.push(String(ctx.strokeStyle).toLowerCase());
    realStrokeRect(x, y, w, h);
  };
  const list = host.frame(t);
  const underlay = awsUnderlay(scene, mode);
  paintFrame(
    ctx,
    list,
    {
      width,
      height,
      bounds,
      background,
      hiddenMarkers: portMarkerKeys(engineJson),
      ...(underlay ? { underlay } : {}),
    },
    text,
  );
  paintAwsOverlay(
    ctx,
    { width, height, bounds },
    scene,
    list,
    t,
    mode,
    background,
    legendLayoutFor(scene, info.bounds, view),
  );
  const k = Math.min(width / bounds[2], height / bounds[3]);
  const map = {
    k,
    ox: (width - bounds[2] * k) / 2 - bounds[0] * k,
    oy: (height - bounds[3] * k) / 2 - bounds[1] * k,
  };
  const L = scene.layout;
  const box = (r: { x: number; y: number; w: number; h: number }): number[] => [r.x, r.y, r.w, r.h];
  return {
    png: canvas.toDataURL("image/png"),
    width,
    height,
    bounds,
    mode,
    draws,
    strokes,
    tiles: L.tiles.map((x) => ({
      id: x.id,
      iconBox: box(x.iconBox),
      lines: x.lineBoxes.map(box),
      label: x.lines,
    })),
    containers: L.containers.map((c) => ({
      id: c.id,
      kind: c.kind,
      frame: box(c.frame),
      label: box(c.labelBox),
    })),
    badges: L.badges.map((b) => ({ x: b.x, y: b.y, r: b.r })),
    missingIcons: L.missingIcons,
    map,
  };
}

async function images(
  docJson: string,
  engineJson: string,
  t: number,
): Promise<{
  png: { size: number; type: string; width: number; height: number };
  svg: { size: number; images: number; groups: number; services: number; parseError: boolean };
  expected: { width: number; height: number };
}> {
  const doc = JSON.parse(docJson) as CanonicalDocument;
  const { host, text } = await setup(engineJson);
  const scene = createAwsScene(
    doc,
    canvasMeasure(document.createElement("canvas").getContext("2d")!),
  )!;
  const req = { engine: host, text, at: t, aws: scene, scale: 2 };
  const png = await exportPng(req);
  const bmp = await createImageBitmap(png);
  const svgBlob = await exportSvg(req);
  const svgText = await svgBlob.text();
  const parsed = new DOMParser().parseFromString(svgText, "image/svg+xml");
  const b = contentBounds(host.loaded!.bounds, scene);
  return {
    png: { size: png.size, type: png.type, width: bmp.width, height: bmp.height },
    svg: {
      size: svgBlob.size,
      images: parsed.querySelectorAll("image").length,
      groups: parsed.querySelectorAll("[data-aws-group]").length,
      services: parsed.querySelectorAll("[data-aws-service]").length,
      parseError: parsed.querySelector("parsererror") !== null,
    },
    expected: { width: Math.round((b[2] + 48) * 2), height: Math.round((b[3] + 48) * 2) },
  };
}

(globalThis as unknown as { AwsTest: unknown }).AwsTest = { render, images };
