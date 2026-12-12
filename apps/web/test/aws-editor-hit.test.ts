import { describe, expect, it } from "vitest";
import { buildAwsFixture } from "@archflow/aws-architecture";
import {
  elementRect,
  findFreeSpot,
  hitElement,
  innermostGroup,
  overlaps,
} from "../src/aws-editor-hit.ts";
import { EditorHistory } from "../src/aws-editor-history.ts";
import { nudgeOffset, NUDGE } from "../src/aws-editor.ts";
import {
  MAX_SEARCH_RESULTS,
  PALETTE_CONTAINERS,
  paletteSections,
} from "../src/aws-palette-model.ts";
import { getService } from "@archflow/aws-architecture";

const doc = buildAwsFixture("A");

describe("hit testing", () => {
  it("hits a node at its centre and reports the nodes' container as the drop target", () => {
    const n = doc.diagram.nodes.find((x) => x.service && x.groupId)!;
    const p = { x: n.x + n.w / 2, y: n.y + n.h / 2 };
    expect(hitElement(doc, p)).toEqual({ type: "node", id: n.id });
    const target = innermostGroup(doc, p);
    expect(target).toBe(n.groupId);
  });

  it("returns the innermost container, ignoring excluded groups", () => {
    const n = doc.diagram.nodes.find((x) => x.service && x.groupId)!;
    const p = { x: n.x + n.w / 2, y: n.y + n.h / 2 };
    const inner = innermostGroup(doc, p)!;
    const outer = innermostGroup(doc, p, new Set([inner]));
    expect(outer).not.toBe(inner);
    const f = (id: string) => doc.diagram.groups.find((g) => g.id === id)!.frame!;
    expect(f(outer!).w * f(outer!).h).toBeGreaterThan(f(inner).w * f(inner).h);
  });

  it("hits nothing far outside the diagram", () => {
    expect(hitElement(doc, { x: -5000, y: -5000 })).toBeUndefined();
    expect(innermostGroup(doc, { x: -5000, y: -5000 })).toBeUndefined();
  });

  it("gives the geometry of nodes and containers", () => {
    const g = doc.diagram.groups.find((x) => x.frame)!;
    expect(elementRect(doc, { type: "group", id: g.id })).toEqual(g.frame);
    expect(elementRect(doc, { type: "node", id: "missing" })).toBeUndefined();
  });
});

describe("free spot search", () => {
  const size = { w: 100, h: 80 };
  it("keeps the wanted position when it is free", () => {
    expect(findFreeSpot(size, { x: 10, y: 10 }, [])).toEqual({ x: 10, y: 10 });
  });
  it("moves off an obstacle and stays inside the area", () => {
    const area = { x: 0, y: 0, w: 400, h: 300 };
    const obstacle = { x: 0, y: 0, w: 120, h: 100 };
    const p = findFreeSpot(size, { x: 10, y: 10 }, [obstacle], area);
    expect(overlaps({ ...p, ...size }, obstacle)).toBe(false);
    expect(p.x).toBeGreaterThanOrEqual(0);
    expect(p.x + size.w).toBeLessThanOrEqual(400);
    expect(p.y + size.h).toBeLessThanOrEqual(300);
  });
  it("falls back below everything when the area is full, deterministically", () => {
    const area = { x: 0, y: 0, w: 120, h: 100 };
    const full = [{ x: 0, y: 0, w: 120, h: 100 }];
    const a = findFreeSpot(size, { x: 0, y: 0 }, full, area);
    const b = findFreeSpot(size, { x: 0, y: 0 }, full, area);
    expect(a).toEqual(b);
    expect(a.y).toBeGreaterThanOrEqual(100);
  });
});

describe("history", () => {
  it("undoes, redoes and drops the redo branch on a new edit", () => {
    const h = new EditorHistory<string>("a");
    expect(h.canUndo).toBe(false);
    h.push("to b", "b");
    h.push("to c", "c");
    expect(h.present).toBe("c");
    expect(h.undoLabel).toBe("to c");
    expect(h.undo()).toBe("b");
    expect(h.redoLabel).toBe("to c");
    expect(h.redo()).toBe("c");
    h.undo();
    h.push("to d", "d");
    expect(h.canRedo).toBe(false);
    expect(h.undo()).toBe("b");
    expect(h.undo()).toBe("a");
    expect(h.undo()).toBeUndefined();
  });
  it("bounds the number of undo steps and can start over", () => {
    const h = new EditorHistory<number>(0, "Start", 3);
    for (let i = 1; i <= 10; i++) h.push(`n${i}`, i);
    expect(h.undoDepth).toBe(3);
    h.replacePresent(99);
    expect(h.present).toBe(99);
    h.reset(5);
    expect(h.present).toBe(5);
    expect(h.canUndo).toBe(false);
  });
});

describe("keyboard nudge", () => {
  it("maps arrow keys to offsets and Shift to the large step", () => {
    expect(nudgeOffset("ArrowLeft", false)).toEqual({ x: -NUDGE.small, y: 0 });
    expect(nudgeOffset("ArrowDown", true)).toEqual({ x: 0, y: NUDGE.large });
    expect(nudgeOffset("a", false)).toBeUndefined();
  });
});

describe("palette model", () => {
  it("lists containers and every category without a query", () => {
    const sections = paletteSections("");
    expect(sections[0]!.id).toBe("containers");
    expect(sections[0]!.entries).toHaveLength(PALETTE_CONTAINERS.length);
    expect(sections.length).toBeGreaterThan(8);
    for (const s of sections.slice(1))
      for (const e of s.entries) {
        expect(e.item.type).toBe("service");
        if (e.item.type === "service") expect(getService(e.item.serviceId)).toBeDefined();
      }
  });
  it("searches by short name and alias, ranked, and is bounded", () => {
    const r = paletteSections("s3").find((s) => s.id === "results")!;
    expect(r.entries[0]!.name).toBe("S3");
    expect(paletteSections("lambda").find((s) => s.id === "results")!.entries[0]!.item).toEqual({
      type: "service",
      serviceId: "aws.lambda",
    });
    for (const q of ["a", "e", "amazon"])
      expect(
        paletteSections(q).find((s) => s.id === "results")!.entries.length,
      ).toBeLessThanOrEqual(MAX_SEARCH_RESULTS);
  });
  it("matches containers by name and returns nothing for nonsense", () => {
    expect(paletteSections("subnet")[0]!.entries.length).toBe(3);
    expect(paletteSections("zzzzqqqq")).toEqual([]);
  });
});
