/** Scene 184 — Slug Lottie flip-book (experimental). Plays a real Lottie animation
 *  (the Microsoft Teams logo, `teams.json`) through the Slug glyph pipeline — with NO
 *  Lottie renderer, NO GPU path morphing, and NO tessellation engine.
 *
 *  The idea: a Lottie animation guarantees a CONSTANT vertex count across every keyframe of
 *  a morphing path, and this file's layers neither appear nor disappear over the timeline, so
 *  every frame is the SAME set of closed Bézier contours — only the control points move. That
 *  means each animation frame can be pre-baked, on the CPU, into a fixed set of Slug glyphs
 *  (one flat-filled outline per shape layer). Playback is then a flip-book: every displayed
 *  frame we just swap which pre-baked glyphs the Slug renderer draws — the exact trick a sprite
 *  sheet uses, but with resolution-independent vector glyphs instead of bitmaps.
 *
 *  Bake pipeline (all on load, in plain JS):
 *    1. sample each layer's morphing path at frame f (per-vertex lerp — Lottie "morphing" is just
 *       a lerp because vertex counts match) → a cubic-Bézier contour;
 *    2. apply the layer + group affine transforms, flip Y (Lottie is y-down, Slug is y-up) and
 *       centre the 1500×1500 comp on the origin;
 *    3. convert each cubic segment to two quadratics (`cubicToQuadratics`, the Slug 3/4 rule) —
 *       straight edges become a single degenerate quadratic;
 *    4. emit one `GlyphCurves` per layer, flat-filled with a representative colour (solid fill
 *       colour, or the average of a gradient's stops), its alpha driven by the layer's animated
 *       opacity. Gradients and (here zero-width) strokes are intentionally flattened — this is a
 *       first, deliberately minimal proof of the flip-book concept.
 *
 *  All frames' glyphs live in ONE `GlyphStorage` (uploaded once); each displayed frame calls
 *  `updateTextData` to point the run at that frame's glyph subset. */

import {
    createEngine,
    startEngine,
    createGlyphStorage,
    createTextData,
    updateTextData,
    createTextLayer,
    createTextRenderer,
    registerTextRenderer,
    cubicToQuadratics,
    type QuadCurve,
    type GlyphBounds,
    type GlyphCurves,
    type GlyphRun,
    type CurveSetId,
    type PlacedGlyph,
} from "babylon-lite";

const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
const rot = document.getElementById("rot") as HTMLInputElement;
const opacity = document.getElementById("opacity") as HTMLInputElement;
const rotVal = document.getElementById("rotVal")!;
const opacityVal = document.getElementById("opacityVal")!;
const gridChk = document.getElementById("grid") as HTMLInputElement;
const cadenceSel = document.getElementById("cadence") as HTMLSelectElement;

type RGBA = [number, number, number, number];
type Mat2D = [number, number, number, number, number, number];

// ─── Minimal Lottie value model (only the fields this animation uses) ───────────

interface Easing {
    x: number | number[];
    y: number | number[];
}
interface Keyframe {
    t: number;
    s?: unknown;
    e?: unknown;
    h?: number;
    i?: Easing;
    o?: Easing;
}
/** An animatable property: `a=1` → keyframes in `k`; `a=0` → a constant value in `k`. */
interface Prop {
    a: number;
    k: unknown;
}
/** One Bézier contour: absolute vertices `v`, in/out tangents `i`/`o` (relative), closed `c`. */
interface ShapeData {
    v: [number, number][];
    i: [number, number][];
    o: [number, number][];
    c: boolean;
}
interface Transform {
    a?: Prop;
    p?: Prop;
    s?: Prop;
    r?: Prop;
    o?: Prop;
}
interface ShapeItem {
    ty: string;
    it?: ShapeItem[];
    ks?: Prop; // sh path
    p?: Prop;
    s?: Prop;
    r?: unknown;
    a?: Prop;
    o?: Prop;
    c?: Prop; // fill colour
    t?: number; // gradient type
    g?: { p: number; k: Prop }; // gradient stops
    w?: Prop; // stroke width
    hd?: boolean;
}
interface Layer {
    ind: number;
    parent?: number;
    ty: number;
    ip: number;
    op: number;
    ks: Transform;
    shapes?: ShapeItem[];
}
interface LottieFile {
    w: number;
    h: number;
    fr: number;
    ip: number;
    op: number;
    layers: Layer[];
}

// ─── Keyframe sampling (standard Lottie cubic-bezier easing) ────────────────────

function comp(e: Easing | undefined, axis: "x" | "y", fallback: number): number {
    if (!e) {
        return fallback;
    }
    const val = e[axis];
    return Array.isArray(val) ? val[0]! : val;
}

/** CSS cubic-bezier ease: given linear fraction `x`, return eased `y`. */
function ease(x: number, x1: number, y1: number, x2: number, y2: number): number {
    if (x <= 0) {
        return 0;
    }
    if (x >= 1) {
        return 1;
    }
    const ax = 1 - 3 * x2 + 3 * x1;
    const bx = 3 * x2 - 6 * x1;
    const cx = 3 * x1;
    const ay = 1 - 3 * y2 + 3 * y1;
    const by = 3 * y2 - 6 * y1;
    const cy = 3 * y1;
    let t = x;
    for (let i = 0; i < 8; i++) {
        const xt = ((ax * t + bx) * t + cx) * t - x;
        if (Math.abs(xt) < 1e-6) {
            break;
        }
        const d = (3 * ax * t + 2 * bx) * t + cx;
        if (Math.abs(d) < 1e-6) {
            break;
        }
        t -= xt / d;
    }
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return ((ay * t + by) * t + cy) * t;
}

interface Segment {
    k: Keyframe;
    next: Keyframe | null;
    f: number;
}

function findSegment(keys: Keyframe[], frame: number): Segment {
    if (frame <= keys[0]!.t) {
        return { k: keys[0]!, next: keys[1] ?? null, f: 0 };
    }
    const last = keys[keys.length - 1]!;
    if (frame >= last.t) {
        return { k: last, next: null, f: 0 };
    }
    let i = 0;
    while (i < keys.length - 1 && keys[i + 1]!.t <= frame) {
        i++;
    }
    const k = keys[i]!;
    const next = keys[i + 1]!;
    if (k.h === 1) {
        return { k, next, f: 0 };
    }
    const lin = (frame - k.t) / (next.t - k.t);
    const f = ease(lin, comp(k.o, "x", 0), comp(k.o, "y", 0), comp(k.i, "x", 1), comp(k.i, "y", 1));
    return { k, next, f };
}

function asNumber(v: unknown): number {
    return Array.isArray(v) ? (v[0] as number) : (v as number);
}

function sampleScalar(prop: Prop | undefined, frame: number, fallback: number): number {
    if (!prop) {
        return fallback;
    }
    if (prop.a !== 1) {
        return asNumber(prop.k);
    }
    const { k, next, f } = findSegment(prop.k as Keyframe[], frame);
    const v0 = asNumber(k.s);
    if (!next || f === 0) {
        return v0;
    }
    const v1 = asNumber(k.e !== undefined ? k.e : next.s);
    return v0 + (v1 - v0) * f;
}

function sampleMulti(prop: Prop | undefined, frame: number, out: number[]): number[] {
    if (!prop) {
        return out;
    }
    if (prop.a !== 1) {
        const k = prop.k as number[];
        for (let i = 0; i < k.length; i++) {
            out[i] = k[i]!;
        }
        return out;
    }
    const { k, next, f } = findSegment(prop.k as Keyframe[], frame);
    const s0 = k.s as number[];
    if (!next || f === 0) {
        for (let i = 0; i < s0.length; i++) {
            out[i] = s0[i]!;
        }
        return out;
    }
    const s1 = (k.e !== undefined ? k.e : next.s) as number[];
    for (let i = 0; i < s0.length; i++) {
        out[i] = s0[i]! + (s1[i]! - s0[i]!) * f;
    }
    return out;
}

/** Sample a morphing shape: a straight per-vertex lerp (Lottie guarantees a constant vertex count). */
function sampleShape(prop: Prop, frame: number): ShapeData {
    if (prop.a !== 1) {
        return prop.k as ShapeData;
    }
    const { k, next, f } = findSegment(prop.k as Keyframe[], frame);
    const s0 = (k.s as ShapeData[])[0]!;
    if (!next || f === 0) {
        return s0;
    }
    const s1 = ((k.e !== undefined ? k.e : next.s) as ShapeData[])[0]!;
    const n = s0.v.length;
    const v: [number, number][] = new Array(n);
    const inT: [number, number][] = new Array(n);
    const outT: [number, number][] = new Array(n);
    for (let j = 0; j < n; j++) {
        v[j] = [s0.v[j]![0] + (s1.v[j]![0] - s0.v[j]![0]) * f, s0.v[j]![1] + (s1.v[j]![1] - s0.v[j]![1]) * f];
        inT[j] = [s0.i[j]![0] + (s1.i[j]![0] - s0.i[j]![0]) * f, s0.i[j]![1] + (s1.i[j]![1] - s0.i[j]![1]) * f];
        outT[j] = [s0.o[j]![0] + (s1.o[j]![0] - s0.o[j]![0]) * f, s0.o[j]![1] + (s1.o[j]![1] - s0.o[j]![1]) * f];
    }
    return { v, i: inT, o: outT, c: s0.c };
}

// ─── 2D affine (Lottie transform composition) ──────────────────────────────────

/** m * n (apply `n` first, then `m`). */
function mul(m: Mat2D, n: Mat2D): Mat2D {
    return [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
}

/** Lottie transform: T(position) · R(rotation) · S(scale) · T(-anchor). */
function transformMatrix(t: Transform, frame: number): Mat2D {
    const a = sampleMulti(t.a, frame, [0, 0]);
    const p = sampleMulti(t.p, frame, [0, 0]);
    const s = sampleMulti(t.s, frame, [100, 100]);
    const rad = (sampleScalar(t.r, frame, 0) * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const sx = s[0]! / 100;
    const sy = s[1]! / 100;
    const ma = cos * sx;
    const mb = sin * sx;
    const mc = -sin * sy;
    const md = cos * sy;
    return [ma, mb, mc, md, p[0]! - (ma * a[0]! + mc * a[1]!), p[1]! - (mb * a[0]! + md * a[1]!)];
}

// ─── Parse: flatten shape layers into per-layer bakeable groups ─────────────────

/** One flat-filled contour source: a morphing path, its representative colour, and the
 *  transform of the group that owns it. */
interface Group {
    path: Prop;
    color: RGBA; // rgb only; alpha is the layer opacity at bake time
    transform: Transform;
}

/** Average a gradient's stop colours into one representative RGB. */
function gradientColor(g: { p: number; k: Prop }): RGBA {
    const raw = (g.k.a === 1 ? (g.k.k as { s: number[] }[])[0]!.s : (g.k.k as number[])) as number[];
    const n = g.p;
    let r = 0;
    let gg = 0;
    let b = 0;
    for (let i = 0; i < n; i++) {
        r += raw[i * 4 + 1]!;
        gg += raw[i * 4 + 2]!;
        b += raw[i * 4 + 3]!;
    }
    return [r / n, gg / n, b / n, 1];
}

/** Walk a shape group's items: collect its sh paths, its transform, and a representative fill
 *  colour (the first solid or gradient fill). Recurses into nested groups. */
function collectGroups(items: ShapeItem[], parent: Transform, out: Group[]): void {
    const paths: Prop[] = [];
    let color: RGBA | null = null;
    let transform: Transform = parent;
    for (const it of items) {
        if (it.hd) {
            continue;
        }
        switch (it.ty) {
            case "gr":
                collectGroups(it.it ?? [], parent, out);
                break;
            case "sh":
                if (it.ks) {
                    paths.push(it.ks);
                }
                break;
            case "tr":
                transform = { a: it.a, p: it.p, s: it.s, r: it.r as Prop | undefined, o: it.o };
                break;
            case "fl":
                if (!color && it.c) {
                    const c = it.c.a === 1 ? (it.c.k as { s: number[] }[])[0]!.s : (it.c.k as number[]);
                    color = [c[0]!, c[1]!, c[2]!, 1];
                }
                break;
            case "gf":
                if (!color && it.g) {
                    color = gradientColor(it.g);
                }
                break;
            // "st" strokes are zero-width in this file — skipped.
        }
    }
    for (const path of paths) {
        out.push({ path, color: color ?? [0.5, 0.5, 0.6, 1], transform });
    }
}

interface ParsedLayer {
    ind: number;
    parent?: number;
    ip: number;
    op: number;
    transform: Transform;
    groups: Group[];
}

// ─── Bake: sample a contour into centred, Y-flipped Slug quadratics ─────────────

/** Enclosing bounds of every control point (Slug sizes its render quad and curve bands to these). */
function boundsOf(curves: readonly QuadCurve[]): GlyphBounds {
    let xMin = Infinity;
    let yMin = Infinity;
    let xMax = -Infinity;
    let yMax = -Infinity;
    for (const c of curves) {
        xMin = Math.min(xMin, c.p0x, c.p1x, c.p2x);
        yMin = Math.min(yMin, c.p0y, c.p1y, c.p2y);
        xMax = Math.max(xMax, c.p0x, c.p1x, c.p2x);
        yMax = Math.max(yMax, c.p0y, c.p1y, c.p2y);
    }
    return { xMin, yMin, xMax, yMax };
}

const HALF = 750; // comp is 1500×1500; centre it and flip Y (Lottie y-down → Slug y-up)

/** Map a comp-space point through the affine `m`, then centre + flip Y into Slug shape space. */
function mapPoint(m: Mat2D, x: number, y: number): [number, number] {
    const px = m[0] * x + m[2] * y + m[4];
    const py = m[1] * x + m[3] * y + m[5];
    return [px - HALF, HALF - py];
}

/** Sample a morphing contour at `frame`, transform by `m`, and emit a closed quadratic outline. */
function contourToQuads(sd: ShapeData, m: Mat2D): QuadCurve[] {
    const n = sd.v.length;
    if (n < 2) {
        return [];
    }
    const out: QuadCurve[] = [];
    const segCount = sd.c ? n : n - 1;
    for (let j = 0; j < segCount; j++) {
        const j1 = (j + 1) % n;
        const straight = Math.abs(sd.o[j]![0]) < 1e-4 && Math.abs(sd.o[j]![1]) < 1e-4 && Math.abs(sd.i[j1]![0]) < 1e-4 && Math.abs(sd.i[j1]![1]) < 1e-4;
        const p0 = mapPoint(m, sd.v[j]![0], sd.v[j]![1]);
        const p3 = mapPoint(m, sd.v[j1]![0], sd.v[j1]![1]);
        if (straight) {
            out.push({ p0x: p0[0], p0y: p0[1], p1x: (p0[0] + p3[0]) * 0.5, p1y: (p0[1] + p3[1]) * 0.5, p2x: p3[0], p2y: p3[1] });
            continue;
        }
        const p1 = mapPoint(m, sd.v[j]![0] + sd.o[j]![0], sd.v[j]![1] + sd.o[j]![1]);
        const p2 = mapPoint(m, sd.v[j1]![0] + sd.i[j1]![0], sd.v[j1]![1] + sd.i[j1]![1]);
        const [qa, qb] = cubicToQuadratics(p0[0], p0[1], p1[0], p1[1], p2[0], p2[1], p3[0], p3[1]);
        out.push(qa, qb);
    }
    return out;
}

async function loadLottie(url: string): Promise<LottieFile> {
    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`Failed to load ${url}: ${res.status}`);
    }
    return (await res.json()) as LottieFile;
}

async function run(): Promise<void> {
    const engine = await createEngine(canvas);
    const file = await loadLottie("/teams.json");

    // Flatten layers (Lottie draws back-to-front → reverse array order).
    const parsed: ParsedLayer[] = [];
    for (const layer of file.layers) {
        if (layer.ty !== 4 || !layer.shapes) {
            continue;
        }
        const groups: Group[] = [];
        collectGroups(layer.shapes, {}, groups);
        parsed.push({ ind: layer.ind, parent: layer.parent, ip: layer.ip, op: layer.op, transform: layer.ks, groups });
    }
    const byInd = new Map<number, ParsedLayer>();
    for (const p of parsed) {
        byInd.set(p.ind, p);
    }

    /** Resolve a layer's world matrix (parent chain applied), memoised per frame. */
    function resolveWorld(pl: ParsedLayer, frame: number, cache: Map<number, Mat2D>, depth: number): Mat2D {
        const hit = cache.get(pl.ind);
        if (hit) {
            return hit;
        }
        let world = transformMatrix(pl.transform, frame);
        if (pl.parent !== undefined && depth < 32) {
            const parent = byInd.get(pl.parent);
            if (parent) {
                world = mul(resolveWorld(parent, frame, cache, depth + 1), world);
            }
        }
        cache.set(pl.ind, world);
        return world;
    }

    // Bake every frame into flat-colour Slug glyphs; all frames share ONE curve set.
    const CURVE_SET: CurveSetId = "lottie";
    const inner = new Map<number, GlyphCurves>();
    const frameCount = file.op - file.ip;
    const frameGlyphs: PlacedGlyph[][] = [];
    let nextId = 0;
    for (let f = 0; f < frameCount; f++) {
        const frame = file.ip + f;
        const cache = new Map<number, Mat2D>();
        const placed: PlacedGlyph[] = [];
        // Reverse order: last layer drawn first (bottom), layer #1 (the "T") last (on top).
        for (let li = parsed.length - 1; li >= 0; li--) {
            const pl = parsed[li]!;
            if (frame < pl.ip || frame >= pl.op) {
                continue;
            }
            const alpha = sampleScalar(pl.transform.o, frame, 100) / 100;
            if (alpha <= 0.004) {
                continue;
            }
            const world = resolveWorld(pl, frame, cache, 0);
            for (const group of pl.groups) {
                const gm = mul(world, transformMatrix(group.transform, frame));
                const curves = contourToQuads(sampleShape(group.path, frame), gm);
                if (curves.length === 0) {
                    continue;
                }
                const id = nextId++;
                inner.set(id, { glyphId: id, curves, bounds: boundsOf(curves) });
                placed.push({ glyphId: id, x: 0, y: 0, color: [group.color[0], group.color[1], group.color[2], alpha] });
            }
        }
        frameGlyphs.push(placed);
    }

    const ppu = 0.42; // 1500 comp units → ~630 px

    // Contact-sheet grid: lay every baked frame out, `cols` frames per row.
    // Global content bounds (comp units, already centred by mapPoint) size each cell.
    let gMinX = Infinity;
    let gMinY = Infinity;
    let gMaxX = -Infinity;
    let gMaxY = -Infinity;
    for (const g of inner.values()) {
        if (g.bounds.xMin < gMinX) gMinX = g.bounds.xMin;
        if (g.bounds.yMin < gMinY) gMinY = g.bounds.yMin;
        if (g.bounds.xMax > gMaxX) gMaxX = g.bounds.xMax;
        if (g.bounds.yMax > gMaxY) gMaxY = g.bounds.yMax;
    }
    const contentCX = (gMinX + gMaxX) / 2;
    const contentCY = (gMinY + gMaxY) / 2;
    const boxW = (gMaxX - gMinX) * 1.12; // 12% gutter between cells
    const boxH = (gMaxY - gMinY) * 1.12;

    const buildGrid = (cols: number): { glyphs: PlacedGlyph[]; ppu: number } => {
        const rows = Math.ceil(frameCount / cols);
        const gridPpu = Math.min((window.innerWidth * 0.94) / (cols * boxW), (window.innerHeight * 0.9) / (rows * boxH));
        const cellW = boxW * gridPpu;
        const cellH = boxH * gridPpu;
        const glyphs: PlacedGlyph[] = [];
        for (let f = 0; f < frameCount; f++) {
            const col = f % cols;
            const row = Math.floor(f / cols);
            // pen so each frame's content-centre lands at its cell centre (+y is up).
            const penX = (col - (cols - 1) / 2) * cellW - contentCX * gridPpu;
            const penY = ((rows - 1) / 2 - row) * cellH - contentCY * gridPpu;
            for (const g of frameGlyphs[f]!) {
                glyphs.push({ glyphId: g.glyphId, x: penX, y: penY, color: g.color });
            }
        }
        return { glyphs, ppu: gridPpu };
    };

    const storage = createGlyphStorage(new Map([[CURVE_SET, inner]]));
    const firstRun: GlyphRun = { curveSet: CURVE_SET, glyphs: frameGlyphs[0]!, pixelsPerFontUnit: ppu };
    const data = createTextData(storage, [firstRun]);

    const layer = createTextLayer(data, {
        positionPx: { x: window.innerWidth / 2, y: window.innerHeight / 2 },
        scale: 1,
        rotationRad: 0,
        opacity: 1,
    });

    const tr = createTextRenderer(engine, {
        layers: [layer],
        clearValue: { r: 0.96, g: 0.97, b: 0.98, a: 1 },
    });
    registerTextRenderer(tr);

    rot.addEventListener("input", () => {
        layer.rotationRad = (+rot.value * Math.PI) / 180;
        rotVal.textContent = rot.value + "°";
    });
    opacity.addEventListener("input", () => {
        layer.opacity = +opacity.value;
        opacityVal.textContent = (+opacity.value).toFixed(2);
    });

    // Drag-to-move (CSS pixels — matches layer.positionPx units).
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    canvas.addEventListener("pointerdown", (e) => {
        dragging = true;
        lastX = e.clientX;
        lastY = e.clientY;
        canvas.classList.add("dragging");
        canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener("pointermove", (e) => {
        if (!dragging) {
            return;
        }
        layer.positionPx.x += e.clientX - lastX;
        layer.positionPx.y += e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
    });
    const endDrag = (e: PointerEvent): void => {
        if (!dragging) {
            return;
        }
        dragging = false;
        canvas.classList.remove("dragging");
        canvas.releasePointerCapture(e.pointerId);
    };
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);

    // Wheel-to-scale, cursor-anchored and eased (matches scene182's smooth zoom).
    let targetScale = layer.scale;
    let anchorX = window.innerWidth / 2;
    let anchorY = window.innerHeight / 2;
    canvas.addEventListener(
        "wheel",
        (e) => {
            e.preventDefault();
            targetScale = Math.min(40, Math.max(0.05, targetScale * Math.exp(-e.deltaY * 0.001)));
            anchorX = e.clientX;
            anchorY = e.clientY;
        },
        { passive: false }
    );

    // Flip-book playback + smooth zoom, driven off one rAF loop.
    const t0 = performance.now();
    let lastFrame = -1;

    // Grid (contact-sheet) mode toggle. Recentres + resets zoom on every switch.
    let gridMode = false;
    const applyMode = (): void => {
        layer.positionPx.x = window.innerWidth / 2;
        layer.positionPx.y = window.innerHeight / 2;
        layer.scale = 1;
        targetScale = 1;
        anchorX = window.innerWidth / 2;
        anchorY = window.innerHeight / 2;
        if (gridMode) {
            const cols = Math.max(1, Math.round(file.fr * +cadenceSel.value));
            const grid = buildGrid(cols);
            updateTextData(data, { update: "reset", runs: [{ curveSet: CURVE_SET, glyphs: grid.glyphs, pixelsPerFontUnit: grid.ppu }] });
        } else {
            lastFrame = -1; // force the flip-book to re-push the current frame next tick
        }
    };
    gridChk.addEventListener("change", () => {
        gridMode = gridChk.checked;
        applyMode();
    });
    cadenceSel.addEventListener("change", () => {
        if (gridMode) {
            applyMode();
        }
    });

    const tick = (): void => {
        const cur = layer.scale;
        if (Math.abs(targetScale - cur) > 1e-4) {
            const next = cur + (targetScale - cur) * 0.18;
            const k = next / cur;
            layer.positionPx.x = anchorX + (layer.positionPx.x - anchorX) * k;
            layer.positionPx.y = anchorY + (layer.positionPx.y - anchorY) * k;
            layer.scale = next;
        }
        if (!gridMode) {
            const idx = Math.floor(((performance.now() - t0) / 1000) * file.fr) % frameCount;
            if (idx !== lastFrame) {
                lastFrame = idx;
                updateTextData(data, { update: "reset", runs: [{ curveSet: CURVE_SET, glyphs: frameGlyphs[idx]!, pixelsPerFontUnit: ppu }] });
            }
        }
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);

    await startEngine(engine);
    canvas.dataset.ready = "true";
}

void run();
