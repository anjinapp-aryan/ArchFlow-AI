/**
 * Story Mode and simulation for the AWS diagrams (pure logic, no DOM, unit tested in Node).
 *
 * Two things are offered: the scripted walkthrough of the AWS example diagrams (`withAwsStory`,
 * from `@archflow/aws-architecture`) and AWS simulation presets run through the deterministic
 * simulation engine, shown as an animation with a walkthrough. Everything produced here is
 * labelled "Simulated": it comes from a model with illustrative settings and is not a
 * measurement of real AWS services.
 */
import { validateCanonical, type CanonicalDocument, type Story } from "@archflow/canonical-model";
import {
  AWS_SIMULATION_NOTICE,
  awsMetricRows,
  awsSimulationDocument,
  awsSimulationPreset,
  awsSimulationPresetsFor,
  withAwsStory,
  type AwsMetricRow,
} from "@archflow/aws-architecture";
import { simulationStory, visualize } from "@archflow/simulation";
import { runSimulation } from "./simulate-model.ts";

export { AWS_SIMULATION_NOTICE, withAwsStory };

export interface AwsPresetOption {
  id: string;
  title: string;
  summary: string;
}

/** The simulation presets that fit this diagram, for a picker. */
export function awsPresetOptions(doc: CanonicalDocument): AwsPresetOption[] {
  return awsSimulationPresetsFor(doc).map(({ id, title, summary }) => ({ id, title, summary }));
}

const SIM = "Simulated: ";
const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);
const labelled = (s: string, n: number): string => clip(s.startsWith("Simulated") ? s : SIM + s, n);

/**
 * Marks every title and caption of a generated walkthrough as simulated and adds the notice.
 * The input is not modified.
 */
export function labelSimulatedStory(story: Story): Story {
  return {
    ...story,
    title: labelled(story.title ?? "Simulation", 120),
    description: AWS_SIMULATION_NOTICE,
    chapters: story.chapters.map((c) => ({
      ...c,
      title: labelled(c.title, 80),
      description: c.description ?? AWS_SIMULATION_NOTICE,
      ...(c.captions
        ? { captions: c.captions.map((k) => ({ ...k, text: labelled(k.text, 500) })) }
        : {}),
    })),
  };
}

export interface AwsPresetRun {
  /** The animation of the simulated run (no story attached). */
  document: CanonicalDocument;
  /** Walkthrough of the run, every title and caption labelled as simulated. */
  story: Story;
  /** Headline figures; every label starts with "Simulated". */
  rows: AwsMetricRow[];
  notice: string;
  presetTitle: string;
}

/**
 * Run an AWS preset on a diagram and turn the recording into an animation and a walkthrough.
 * Deterministic: the same diagram and preset always give the same result.
 */
export async function runAwsPreset(
  doc: CanonicalDocument,
  presetId: string,
  options: { cancelled?: () => boolean } = {},
): Promise<{ ok: true; value: AwsPresetRun } | { ok: false; message: string } | undefined> {
  const preset = awsSimulationPreset(presetId);
  if (!preset) return { ok: false, message: `Unknown preset "${presetId}".` };
  if (!preset.applies(doc))
    return { ok: false, message: `"${preset.title}" does not fit this diagram.` };
  const simDoc = awsSimulationDocument(doc);
  const ran = await runSimulation(simDoc, preset.config(doc), {
    ...(options.cancelled ? { cancelled: options.cancelled } : {}),
    pause: () => Promise.resolve(),
  });
  if (ran === undefined) return undefined;
  if (!ran.ok)
    return { ok: false, message: ran.errors[0]?.message ?? "The simulation did not run." };
  const { result } = ran;
  const made = visualize(simDoc, result.events, result.config.durationMs);
  if (!made.ok) return { ok: false, message: made.message };
  const story = labelSimulatedStory(
    simulationStory(made.value.document, result.events, made.value.timeScale, result.config.name),
  );
  const checked = validateCanonical({ ...made.value.document, story }, { directionPolicy: "off" });
  if (!checked.ok)
    return { ok: false, message: checked.errors[0]?.message ?? "The walkthrough is not valid." };
  return {
    ok: true,
    value: {
      document: made.value.document,
      story,
      rows: awsMetricRows(result.metrics),
      notice: AWS_SIMULATION_NOTICE,
      presetTitle: preset.title,
    },
  };
}
