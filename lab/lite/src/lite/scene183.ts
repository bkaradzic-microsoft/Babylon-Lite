/** Scene 183 — Slug native features. Demonstrates the extended Slug rendering paths that the
 *  fragment shader now supports directly (no geometry fakes), each driven by per-glyph flags
 *  packed into the Slug glyph data:
 *
 *    • EVENODD    — even-odd fill rule (self-intersecting pentagram punches its own centre).
 *    • LINEAR     — straight-segment outlines (line endpoints instead of quadratics).
 *    • GRADIENT   — native linear & radial fill gradients applied in the shader.
 *    • MULTICOLOR — one glyph, many colour layers (COLR-style, the color-emoji primitive).
 *    • STROKE     — native stroked outlines with caps + joins from a CPU stroke tessellator.
 *
 *  Everything is hand-authored quadratic-Bézier / line geometry fed straight into a
 *  `GlyphStorage` curve set — no font, no text-shaper. */

import {
    createEngine,
    startEngine,
    createGlyphStorage,
    createTextData,
    createTextLayer,
    createTextRenderer,
    registerTextRenderer,
    type QuadCurve,
    type GlyphBounds,
    type GlyphCurves,
    type GlyphRun,
    type CurveSetId,
    type PlacedGlyph,
    type GlyphGradient,
    type GlyphLayer,
} from "babylon-lite";

const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
const rot = document.getElementById("rot") as HTMLInputElement;
const opacity = document.getElementById("opacity") as HTMLInputElement;
const rotVal = document.getElementById("rotVal")!;
const opacityVal = document.getElementById("opacityVal")!;

type Vec2 = readonly [number, number];
type RGBA = [number, number, number, number];

// ── Geometry helpers ────────────────────────────────────────────────────────

/** Axis-aligned bounds from every control point of a curve list. */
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

/** A straight line as a degenerate quadratic (control point at the segment midpoint). */
function line(a: Vec2, b: Vec2): QuadCurve {
    return { p0x: a[0], p0y: a[1], p1x: (a[0] + b[0]) * 0.5, p1y: (a[1] + b[1]) * 0.5, p2x: b[0], p2y: b[1] };
}

/** Close a ring of vertices with straight edges. */
function polygon(points: readonly Vec2[]): QuadCurve[] {
    const curves: QuadCurve[] = [];
    for (let i = 0; i < points.length; i++) {
        curves.push(line(points[i]!, points[(i + 1) % points.length]!));
    }
    return curves;
}

/** Vertices of a regular n-gon (radius r, centred at c, first vertex at angle `rot0`). */
function regularPolygon(c: Vec2, r: number, n: number, rot0: number): Vec2[] {
    const pts: Vec2[] = [];
    for (let i = 0; i < n; i++) {
        const a = rot0 + (i / n) * Math.PI * 2;
        pts.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]);
    }
    return pts;
}

/** A self-intersecting pentagram: connect every 2nd vertex of a regular pentagon with lines. */
function pentagram(c: Vec2, r: number): QuadCurve[] {
    const v = regularPolygon(c, r, 5, -Math.PI / 2);
    const order = [0, 2, 4, 1, 3];
    const curves: QuadCurve[] = [];
    for (let i = 0; i < 5; i++) {
        curves.push(line(v[order[i]!]!, v[order[(i + 1) % 5]!]!));
    }
    return curves;
}

/** Vertices of an m-point star alternating between outer and inner radii (first tip up). */
function starPoints(c: Vec2, rOuter: number, rInner: number, m: number): Vec2[] {
    const pts: Vec2[] = [];
    for (let i = 0; i < m * 2; i++) {
        const a = -Math.PI / 2 + (i / (m * 2)) * Math.PI * 2;
        const r = i % 2 === 0 ? rOuter : rInner;
        pts.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]);
    }
    return pts;
}

/** A filled circle as `n` quadratic-Bézier arcs (control point at the tangent intersection). */
function circleQuads(c: Vec2, r: number, n = 8): QuadCurve[] {
    const curves: QuadCurve[] = [];
    const step = (Math.PI * 2) / n;
    const cpLen = r / Math.cos(step / 2);
    for (let i = 0; i < n; i++) {
        const a0 = i * step;
        const a1 = (i + 1) * step;
        const mid = (a0 + a1) * 0.5;
        curves.push({
            p0x: c[0] + r * Math.cos(a0),
            p0y: c[1] + r * Math.sin(a0),
            p1x: c[0] + cpLen * Math.cos(mid),
            p1y: c[1] + cpLen * Math.sin(mid),
            p2x: c[0] + r * Math.cos(a1),
            p2y: c[1] + r * Math.sin(a1),
        });
    }
    return curves;
}

/** An annulus (donut): an outer + inner circle contour in one outline. Under the even-odd
 *  (or opposite-winding non-zero) fill rule the inner disc is punched out as a hole. */
function ring(c: Vec2, rOuter: number, rInner: number): QuadCurve[] {
    return [...circleQuads(c, rOuter, 12), ...circleQuads(c, rInner, 12)];
}

// ── Stroker: turns a polyline into native-stroke pieces (each a closed ≤7-quad run) ──────────

/** A stroke rectangle covering segment a→b (half-width h) as a closed 4-line-quad run. */
function strokeSeg(a: Vec2, b: Vec2, h: number): QuadCurve[] {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    dx /= len;
    dy /= len;
    const nx = -dy * h;
    const ny = dx * h;
    return polygon([
        [a[0] + nx, a[1] + ny],
        [b[0] + nx, b[1] + ny],
        [b[0] - nx, b[1] - ny],
        [a[0] - nx, a[1] - ny],
    ]);
}

/** Split a polyline into dashed "on" spans (each a straight [a,b]) by walking arc length. */
function dashSpans(points: readonly Vec2[], closed: boolean, dash: readonly number[]): [Vec2, Vec2][] {
    const spans: [Vec2, Vec2][] = [];
    const segCount = closed ? points.length : points.length - 1;
    let di = 0;
    let rem = dash[0]!;
    let on = true;
    for (let s = 0; s < segCount; s++) {
        const a = points[s]!;
        const b = points[(s + 1) % points.length]!;
        const fullLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
        let pos = 0;
        while (pos < fullLen - 1e-4) {
            const take = Math.min(rem, fullLen - pos);
            const p0: Vec2 = [a[0] + ((b[0] - a[0]) * pos) / fullLen, a[1] + ((b[1] - a[1]) * pos) / fullLen];
            const p1: Vec2 = [a[0] + ((b[0] - a[0]) * (pos + take)) / fullLen, a[1] + ((b[1] - a[1]) * (pos + take)) / fullLen];
            if (on) {
                spans.push([p0, p1]);
            }
            pos += take;
            rem -= take;
            if (rem <= 1e-4) {
                di = (di + 1) % dash.length;
                rem = dash[di]!;
                on = !on;
            }
        }
    }
    return spans;
}

interface StrokeOptions {
    width: number;
    closed?: boolean;
    cap?: "butt" | "round";
    join?: "bevel" | "round";
    dash?: readonly number[];
}

/** Build native-stroke pieces for a polyline: per-segment rectangles plus round joins/caps as
 *  small discs. Each returned run is a closed ≤7-quad chain suitable for `strokeRun`. */
function buildStroke(points: readonly Vec2[], opts: StrokeOptions): QuadCurve[][] {
    const h = opts.width / 2;
    const closed = opts.closed === true;
    const runs: QuadCurve[][] = [];
    if (opts.dash && opts.dash.length > 0) {
        const spans = dashSpans(points, closed, opts.dash);
        for (const [a, b] of spans) {
            runs.push(strokeSeg(a, b, h));
            if (opts.cap === "round") {
                runs.push(circleQuads(a, h, 6));
                runs.push(circleQuads(b, h, 6));
            }
        }
        return runs;
    }
    const segCount = closed ? points.length : points.length - 1;
    for (let s = 0; s < segCount; s++) {
        runs.push(strokeSeg(points[s]!, points[(s + 1) % points.length]!, h));
    }
    if (opts.join === "round") {
        const first = closed ? 0 : 1;
        const last = closed ? points.length : points.length - 1;
        for (let i = first; i < last; i++) {
            runs.push(circleQuads(points[i]!, h, 6));
        }
    }
    if (!closed && opts.cap === "round") {
        runs.push(circleQuads(points[0]!, h, 6));
        runs.push(circleQuads(points[points.length - 1]!, h, 6));
    }
    return runs;
}

// ── Scene assembly ───────────────────────────────────────────────────────────

const CELL = 1000; // authoring box per feature cell
const CENTER: Vec2 = [CELL / 2, CELL / 2];

interface Cell {
    curves: QuadCurve[];
    color: RGBA;
    fillRule?: "nonzero" | "evenodd";
    linear?: boolean;
    gradient?: GlyphGradient;
    layers?: GlyphLayer[];
    strokeRuns?: QuadCurve[][];
}

/** A rounded rectangle from four line edges + four quadratic corners. */
function roundedRect(c: Vec2, halfW: number, halfH: number, r: number): QuadCurve[] {
    const l = c[0] - halfW;
    const rt = c[0] + halfW;
    const b = c[1] - halfH;
    const t = c[1] + halfH;
    return [
        line([l + r, b], [rt - r, b]),
        { p0x: rt - r, p0y: b, p1x: rt, p1y: b, p2x: rt, p2y: b + r },
        line([rt, b + r], [rt, t - r]),
        { p0x: rt, p0y: t - r, p1x: rt, p1y: t, p2x: rt - r, p2y: t },
        line([rt - r, t], [l + r, t]),
        { p0x: l + r, p0y: t, p1x: l, p1y: t, p2x: l, p2y: t - r },
        line([l, t - r], [l, b + r]),
        { p0x: l, p0y: b + r, p1x: l, p1y: b, p2x: l + r, p2y: b },
    ];
}

/** Each demo column contributes one or more stacked cells (top → bottom). */
const columns: Cell[][] = [
    // EVENODD — non-zero (top) fills the star centre; even-odd (bottom) punches it out.
    [
        { curves: pentagram(CENTER, 480), color: [0.95, 0.4, 0.25, 1], fillRule: "nonzero" },
        { curves: pentagram(CENTER, 480), color: [0.2, 0.55, 0.95, 1], fillRule: "evenodd" },
        // A ring/annulus: outer + inner circle in one outline; even-odd punches the hole (font counter).
        { curves: ring(CENTER, 470, 250), color: [0.55, 0.35, 0.85, 1], fillRule: "evenodd" },
    ],
    // LINEAR — straight-segment outlines via the shader's line path (hexagon + star).
    [
        { curves: polygon(regularPolygon(CENTER, 470, 6, 0)), color: [0.55, 0.75, 0.3, 1], linear: true },
        { curves: polygon(starPoints(CENTER, 500, 210, 5)), color: [0.35, 0.7, 0.55, 1], linear: true },
        // A concave block arrow — straight segments tracing a re-entrant (concave) outline.
        {
            curves: polygon([
                [180, 380],
                [560, 380],
                [560, 240],
                [830, 500],
                [560, 760],
                [560, 620],
                [180, 620],
            ]),
            color: [0.9, 0.55, 0.2, 1],
            linear: true,
        },
    ],
    // GRADIENT — native shader gradients. Glyph colour is white so the ramp shows unmodulated.
    //   top: linear gradient across a rounded rect (left → right).
    //   bottom: radial gradient in a hexagon (centre → rim).
    [
        {
            curves: roundedRect(CENTER, 470, 360, 120),
            color: [1, 1, 1, 1],
            gradient: {
                type: "linear",
                p0: [CENTER[0] - 470, CENTER[1]],
                p1: [CENTER[0] + 470, CENTER[1]],
                color0: [0.98, 0.75, 0.2, 1],
                color1: [0.9, 0.2, 0.45, 1],
            },
        },
        {
            curves: polygon(regularPolygon(CENTER, 470, 6, Math.PI / 6)),
            color: [1, 1, 1, 1],
            gradient: {
                type: "radial",
                center: CENTER,
                radius: 470,
                color0: [1, 0.98, 0.85, 1],
                color1: [0.2, 0.35, 0.85, 1],
            },
        },
        // An off-centre radial gradient on a circle → a shaded sphere (highlight up-left → shadow).
        {
            curves: circleQuads(CENTER, 460, 14),
            color: [1, 1, 1, 1],
            gradient: {
                type: "radial",
                center: [350, 660],
                radius: 820,
                color0: [0.85, 0.95, 1, 1],
                color1: [0.1, 0.15, 0.4, 1],
            },
        },
    ],
    // MULTICOLOR — one glyph, many colour layers composited bottom→top (COLR emoji primitive).
    //   top: a smiley — yellow face, two dark eyes, a red smile.
    //   bottom: a blue rounded tile, a white disc, a red star stacked on top.
    [
        {
            curves: [],
            color: [1, 1, 1, 1],
            layers: [
                { curves: circleQuads(CENTER, 460, 10), color: [1, 0.82, 0.1] },
                { curves: [...circleQuads([370, 600], 58, 8), ...circleQuads([630, 600], 58, 8)], color: [0.15, 0.1, 0.05] },
                { curves: roundedRect([500, 345], 175, 50, 50), color: [0.85, 0.2, 0.25] },
            ],
        },
        {
            curves: [],
            color: [1, 1, 1, 1],
            layers: [
                { curves: roundedRect(CENTER, 470, 470, 100), color: [0.2, 0.4, 0.85] },
                { curves: circleQuads(CENTER, 330, 10), color: [0.97, 0.97, 0.98] },
                { curves: polygon(starPoints(CENTER, 300, 130, 5)), color: [0.9, 0.25, 0.3] },
            ],
        },
        // A bullseye: concentric colour layers alternating red / white (COLR-style, many layers).
        {
            curves: [],
            color: [1, 1, 1, 1],
            layers: [
                { curves: circleQuads(CENTER, 460, 12), color: [0.85, 0.2, 0.2] },
                { curves: circleQuads(CENTER, 345, 12), color: [0.97, 0.97, 0.98] },
                { curves: circleQuads(CENTER, 230, 12), color: [0.85, 0.2, 0.2] },
                { curves: circleQuads(CENTER, 115, 12), color: [0.97, 0.97, 0.98] },
            ],
        },
    ],
    // STROKE — native CPU-stroked outlines (per-segment quad runs + round joins/caps as discs).
    //   top: an open zig-zag with round caps + round joins.
    //   bottom: a closed hexagon with a dashed stroke (round dash caps).
    [
        {
            curves: [],
            color: [0.15, 0.17, 0.2, 1],
            strokeRuns: buildStroke(
                [
                    [120, 250],
                    [380, 780],
                    [620, 250],
                    [880, 780],
                ],
                { width: 90, cap: "round", join: "round" }
            ),
        },
        {
            curves: [],
            color: [0.15, 0.17, 0.2, 1],
            strokeRuns: buildStroke(regularPolygon(CENTER, 460, 6, Math.PI / 6), {
                width: 64,
                closed: true,
                cap: "round",
                dash: [120, 90],
            }),
        },
        // A closed 5-point star outline stroked with round joins + caps on a complex concave path.
        {
            curves: [],
            color: [0.15, 0.17, 0.2, 1],
            strokeRuns: buildStroke(starPoints(CENTER, 470, 200, 5), {
                width: 52,
                closed: true,
                cap: "round",
                join: "round",
            }),
        },
    ],
];

async function run(): Promise<void> {
    const engine = await createEngine(canvas);

    const CURVE_SET: CurveSetId = "shapes";
    const inner = new Map<number, GlyphCurves>();
    const glyphs: PlacedGlyph[] = [];

    const ppu = 0.14;
    const colSpacing = 190;
    const rowSpacing = 175;
    const spanCenter = ((columns.length - 1) * colSpacing) / 2;
    const maxRows = Math.max(...columns.map((c) => c.length));

    let nextId = 0;
    columns.forEach((cells, col) => {
        const penX = col * colSpacing - spanCenter;
        cells.forEach((cell, rowIdx) => {
            const penY = ((maxRows - 1) / 2 - rowIdx) * rowSpacing;
            // A STROKE cell expands into one native-stroke glyph per stroke piece, all placed at
            // the same anchor so they compose into a single stroked figure.
            if (cell.strokeRuns) {
                for (const run of cell.strokeRuns) {
                    const id = nextId++;
                    inner.set(id, { glyphId: id, curves: run, bounds: boundsOf(run), strokeRun: run });
                    glyphs.push({ glyphId: id, x: penX, y: penY, color: cell.color });
                }
                return;
            }
            const id = nextId++;
            // A layered (MULTICOLOR) cell derives its bounds from every layer's curves; a plain
            // cell from its own curves.
            const allCurves = cell.layers ? cell.layers.flatMap((l) => l.curves) : cell.curves;
            inner.set(id, {
                glyphId: id,
                curves: cell.curves,
                bounds: boundsOf(allCurves),
                fillRule: cell.fillRule,
                linear: cell.linear,
                gradient: cell.gradient,
                layers: cell.layers,
            });
            glyphs.push({ glyphId: id, x: penX, y: penY, color: cell.color });
        });
    });

    const storage = createGlyphStorage(new Map([[CURVE_SET, inner]]));
    const glyphRun: GlyphRun = { curveSet: CURVE_SET, glyphs, pixelsPerFontUnit: ppu };
    const data = createTextData(storage, [glyphRun]);

    const layer = createTextLayer(data, {
        positionPx: { x: window.innerWidth / 2, y: window.innerHeight / 2 },
        scale: 1,
        rotationRad: 0,
        opacity: 1,
    });

    const tr = createTextRenderer(engine, {
        layers: [layer],
        clearValue: { r: 0.9, g: 0.91, b: 0.93, a: 1 },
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

    // Wheel-to-scale, anchored at the cursor so the point under the mouse stays put. The scale
    // eases toward a target each frame instead of snapping, so zooming feels smooth.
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
    const animateZoom = (): void => {
        const cur = layer.scale;
        if (Math.abs(targetScale - cur) > 1e-4) {
            const next = cur + (targetScale - cur) * 0.18; // exponential ease toward the target
            const k = next / cur;
            layer.positionPx.x = anchorX + (layer.positionPx.x - anchorX) * k;
            layer.positionPx.y = anchorY + (layer.positionPx.y - anchorY) * k;
            layer.scale = next;
        }
        requestAnimationFrame(animateZoom);
    };
    requestAnimationFrame(animateZoom);

    await startEngine(engine);
    canvas.dataset.ready = "true";
}

void run();
