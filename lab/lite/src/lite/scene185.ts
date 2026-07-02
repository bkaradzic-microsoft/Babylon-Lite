/** Scene 185 — Slug flag playground. A single self-intersecting curvy shape (a trefoil-knot
 *  ribbon) whose per-glyph Slug feature flags the user flips live. The *same* geometry is
 *  re-interpreted by the fragment shader as the flags change, and a readout shows the exact
 *  `glyphFlags` bit-word that scene 183's gallery bakes statically — connecting each UI toggle
 *  to the bits in `glyph-storage.ts` / `slug.frag.wgsl`:
 *
 *    • LINEAR       (bit 8)      — straight segments vs quadratic Béziers.
 *    • STROKE count (bits 9-11)  — outline the path instead of filling it.
 *    • EVENODD      (bit 12)     — even-odd fill rule punches the doubly-wound knot centre.
 *    • GRADIENT     (bits 13-15) — none / linear / radial fill gradient.
 *    • MULTICOLOR   (bit 16)     — one glyph as stacked flat-colour layers (COLR primitive).
 *
 *  The three top-level shader paths (fill / stroke / multicolor) are mutually exclusive, so the
 *  panel greys out the controls that don't apply to the current path. */

import {
    createEngine,
    startEngine,
    createGlyphStorage,
    disposeGlyphStorage,
    createTextData,
    updateTextData,
    createTextLayer,
    createTextRenderer,
    registerTextRenderer,
    type QuadCurve,
    type GlyphBounds,
    type GlyphCurves,
    type GlyphStorage,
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
const pathSel = document.getElementById("path") as HTMLSelectElement;
const fillRuleSel = document.getElementById("fillRule") as HTMLSelectElement;
const geomSel = document.getElementById("geom") as HTMLSelectElement;
const gradientSel = document.getElementById("gradient") as HTMLSelectElement;
const capSel = document.getElementById("cap") as HTMLSelectElement;
const joinSel = document.getElementById("join") as HTMLSelectElement;
const dashSel = document.getElementById("dash") as HTMLSelectElement;
const strokeWidth = document.getElementById("strokeWidth") as HTMLInputElement;
const flagsOut = document.getElementById("flags")!;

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

// ── Stroker: polyline → native-stroke pieces (rectangles + caps + joins) ─────
// Caps:  flat · square · round · triangle      Joins:  miter · bevel · round
// Each returned run is one closed convex piece (≤7 quads) suitable for `strokeRun`.

type Cap = "flat" | "square" | "round" | "triangle";
type Join = "miter" | "bevel" | "round";

/** Left normal (90° CCW) of a unit vector. */
function perp(d: Vec2): Vec2 {
    return [-d[1], d[0]];
}
/** Unit vector from a to b. */
function unit(a: Vec2, b: Vec2): Vec2 {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const l = Math.hypot(dx, dy) || 1;
    return [dx / l, dy / l];
}
/** p + d·s. */
function step(p: Vec2, d: Vec2, s: number): Vec2 {
    return [p[0] + d[0] * s, p[1] + d[1] * s];
}
/** Intersection of the two lines (p along d) and (q along e), or null when parallel. */
function intersect(p: Vec2, d: Vec2, q: Vec2, e: Vec2): Vec2 | null {
    const denom = d[0] * e[1] - d[1] * e[0];
    if (Math.abs(denom) < 1e-9) {
        return null;
    }
    const t = ((q[0] - p[0]) * e[1] - (q[1] - p[1]) * e[0]) / denom;
    return [p[0] + d[0] * t, p[1] + d[1] * t];
}

/** Signed area of a closed polygon (positive = CCW in this y-down space). */
function signedArea(pts: readonly Vec2[]): number {
    let a = 0;
    for (let i = 0; i < pts.length; i++) {
        const p = pts[i]!;
        const q = pts[(i + 1) % pts.length]!;
        a += p[0] * q[1] - q[0] * p[1];
    }
    return a / 2;
}

/** Wind a polygon clockwise (negative signed area) so its stroke-run coverage matches the
 *  rectangular bodies. The strokeRun shader reinforces x- and y-scan winding and expects a
 *  single consistent orientation; a reversed piece otherwise leaves a thin notch at the seam. */
function orient(pts: Vec2[]): Vec2[] {
    return signedArea(pts) > 0 ? pts.slice().reverse() : pts;
}

/** The rectangular body covering segment a→b (half-width h) as a closed 4-line-quad run. */
function strokeSeg(a: Vec2, b: Vec2, h: number): QuadCurve[] {
    const u = unit(a, b);
    const n = perp(u);
    return polygon(orient([step(a, n, h), step(b, n, h), step(b, n, -h), step(a, n, -h)]));
}

/** Cap pieces at endpoint P, extending outward along unit `out` (pointing away from the body).
 *  Square/triangle pieces carry a recessed inner base vertex (h back into the body) so their inner
 *  edges cut diagonally across the body interior instead of lying on its end-edge — otherwise the
 *  coincident edge anti-aliases to ~half coverage and leaves a hairline seam across the stroke.
 *  The corner points l/r stay on the true end-edge so the cap corners are fully covered. */
function capPieces(P: Vec2, out: Vec2, h: number, style: Cap): QuadCurve[][] {
    const n = perp(out);
    const l = step(P, n, h);
    const r = step(P, n, -h);
    const baseInner = step(P, out, -h); // recessed apex inside the body (hidden overlap)
    switch (style) {
        case "flat":
            return [];
        case "square":
            return [polygon(orient([l, step(l, out, h), step(r, out, h), r, baseInner]))];
        case "triangle":
            return [polygon(orient([l, step(P, out, h), r, baseInner]))];
        case "round":
            return [circleQuads(P, h, 7)];
    }
}

/** Join pieces filling the outer wedge at vertex V between incoming dir `din` and outgoing `dout`.
 *  Pieces are extended to the inner edge-crossing so they OVERLAP the rectangular bodies rather than
 *  abut them: coincident piece edges would each anti-alias to ~half coverage and leave a hairline
 *  seam crack at the corner. Only the true outer boundary (bevel chord / miter tip edges) is exposed. */
function joinPieces(V: Vec2, din: Vec2, dout: Vec2, h: number, style: Join, miterLimit: number): QuadCurve[][] {
    if (style === "round") {
        return [circleQuads(V, h, 7)];
    }
    const cross = din[0] * dout[1] - din[1] * dout[0];
    if (Math.abs(cross) < 1e-6) {
        return []; // collinear — no gap to fill
    }
    const sgn = cross > 0 ? -1 : 1; // outer side of the turn
    const cornerIn = step(V, perp(din), h * sgn);
    const cornerOut = step(V, perp(dout), h * sgn);
    // Inner edge-crossing: where the two bodies' inner long-edges meet (the joint's inner silhouette
    // apex). Using it as the piece's inner vertex guarantees overlap into both rectangles.
    const inner = intersect(step(V, perp(din), -h * sgn), din, step(V, perp(dout), -h * sgn), dout) ?? V;
    if (style === "bevel") {
        return [polygon(orient([cornerIn, cornerOut, inner]))];
    }
    // miter: extend both outer edges until they meet; fall back to bevel past the miter limit.
    const m = intersect(cornerIn, din, cornerOut, dout);
    if (!m || Math.hypot(m[0] - V[0], m[1] - V[1]) > miterLimit * h) {
        return [polygon(orient([cornerIn, cornerOut, inner]))];
    }
    return [polygon(orient([cornerIn, m, cornerOut, inner]))];
}

/** Split a polyline into the "on" dash intervals, each returned as a polyline that keeps every
 *  interior corner it crosses (so joins can be placed there and caps only at the true dash ends). */
function dashPolylines(points: readonly Vec2[], closed: boolean, dash: readonly number[]): Vec2[][] {
    const n = points.length;
    const segCount = closed ? n : n - 1;
    const cum: number[] = [0];
    for (let s = 0; s < segCount; s++) {
        const a = points[s]!;
        const b = points[(s + 1) % n]!;
        cum.push(cum[s]! + Math.hypot(b[0] - a[0], b[1] - a[1]));
    }
    const total = cum[segCount]!;
    const at = (d: number): Vec2 => {
        let s = 0;
        while (s < segCount - 1 && d > cum[s + 1]!) {
            s++;
        }
        const a = points[s]!;
        const b = points[(s + 1) % n]!;
        const segLen = cum[s + 1]! - cum[s]!;
        const t = segLen > 1e-9 ? (d - cum[s]!) / segLen : 0;
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    };

    const out: Vec2[][] = [];
    let d = 0;
    let di = 0;
    let rem = dash[0]!;
    let on = true;
    while (d < total - 1e-4) {
        const take = Math.min(rem, total - d);
        const d0 = d;
        const d1 = d + take;
        if (on) {
            const poly: Vec2[] = [at(d0)];
            for (let v = 1; v < segCount; v++) {
                if (cum[v]! > d0 + 1e-4 && cum[v]! < d1 - 1e-4) {
                    poly.push(points[v]!);
                }
            }
            poly.push(at(d1));
            out.push(poly);
        }
        d = d1;
        rem -= take;
        if (rem <= 1e-4) {
            di = (di + 1) % dash.length;
            rem = dash[di]!;
            on = !on;
        }
    }
    return out;
}

interface StrokeOptions {
    width: number;
    closed?: boolean;
    cap?: Cap;
    join?: Join;
    dash?: readonly number[];
    miterLimit?: number;
}

/** Emit an OPEN polyline stroke: a rectangle per segment, a join at each interior vertex, and a
 *  cap at each of the two free ends. Shared by the plain open path and every dash interval. */
function emitOpenStroke(pts: readonly Vec2[], h: number, cap: Cap, join: Join, miterLimit: number, runs: QuadCurve[][]): void {
    const n = pts.length;
    if (n < 2) {
        return;
    }
    for (let s = 0; s < n - 1; s++) {
        runs.push(strokeSeg(pts[s]!, pts[s + 1]!, h));
    }
    for (let i = 1; i < n - 1; i++) {
        const din = unit(pts[i - 1]!, pts[i]!);
        const dout = unit(pts[i]!, pts[i + 1]!);
        for (const jp of joinPieces(pts[i]!, din, dout, h, join, miterLimit)) {
            runs.push(jp);
        }
    }
    for (const pc of capPieces(pts[0]!, unit(pts[1]!, pts[0]!), h, cap)) {
        runs.push(pc);
    }
    for (const pc of capPieces(pts[n - 1]!, unit(pts[n - 2]!, pts[n - 1]!), h, cap)) {
        runs.push(pc);
    }
}

/** Build native-stroke pieces for a polyline: per-segment rectangles, plus a join piece at every
 *  interior vertex and a cap piece at every open end (dash ends included). */
function buildStroke(points: readonly Vec2[], opts: StrokeOptions): QuadCurve[][] {
    const h = opts.width / 2;
    const closed = opts.closed === true;
    const cap = opts.cap ?? "flat";
    const join = opts.join ?? "miter";
    const miterLimit = opts.miterLimit ?? 4;
    const runs: QuadCurve[][] = [];

    if (opts.dash && opts.dash.length > 0) {
        for (const poly of dashPolylines(points, closed, opts.dash)) {
            emitOpenStroke(poly, h, cap, join, miterLimit, runs);
        }
        return runs;
    }

    if (!closed) {
        emitOpenStroke(points, h, cap, join, miterLimit, runs);
        return runs;
    }

    const n = points.length;
    for (let s = 0; s < n; s++) {
        runs.push(strokeSeg(points[s]!, points[(s + 1) % n]!, h));
    }
    for (let i = 0; i < n; i++) {
        const din = unit(points[(i - 1 + n) % n]!, points[i]!);
        const dout = unit(points[i]!, points[(i + 1) % n]!);
        for (const jp of joinPieces(points[i]!, din, dout, h, join, miterLimit)) {
            runs.push(jp);
        }
    }
    return runs;
}

// ── The trefoil knot ─────────────────────────────────────────────────────────

const CELL = 1000;
const CENTER: Vec2 = [CELL / 2, CELL / 2];
const KNOT_SCALE = 150; // trefoil param spans ±3 → ±450 around the centre

/** Standard trefoil-knot projection: x = sin t + 2 sin 2t, y = cos t − 2 cos 2t. A smooth closed
 *  curve that self-crosses three times, so its centre is wound twice (→ even-odd hole). */
function knotAt(t: number): Vec2 {
    return [CENTER[0] + (Math.sin(t) + 2 * Math.sin(2 * t)) * KNOT_SCALE, CENTER[1] + (Math.cos(t) - 2 * Math.cos(2 * t)) * KNOT_SCALE];
}

/** `n` points sampled evenly along the knot. */
function knotPoints(n: number, radiusScale = 1): Vec2[] {
    const pts: Vec2[] = [];
    for (let i = 0; i < n; i++) {
        const p = knotAt((i / n) * Math.PI * 2);
        pts.push([CENTER[0] + (p[0] - CENTER[0]) * radiusScale, CENTER[1] + (p[1] - CENTER[1]) * radiusScale]);
    }
    return pts;
}

/** The knot as `n` quadratic Béziers, each passing through the true on-curve midpoint so the
 *  outline stays smooth even with few segments. */
function knotQuads(n: number, radiusScale = 1): QuadCurve[] {
    const scaled = (t: number): Vec2 => {
        const p = knotAt(t);
        return [CENTER[0] + (p[0] - CENTER[0]) * radiusScale, CENTER[1] + (p[1] - CENTER[1]) * radiusScale];
    };
    const curves: QuadCurve[] = [];
    for (let i = 0; i < n; i++) {
        const p0 = scaled((i / n) * Math.PI * 2);
        const p2 = scaled(((i + 1) / n) * Math.PI * 2);
        const m = scaled(((i + 0.5) / n) * Math.PI * 2);
        // Control point that makes the quadratic pass through m at t = 0.5.
        const p1: Vec2 = [2 * m[0] - (p0[0] + p2[0]) / 2, 2 * m[1] - (p0[1] + p2[1]) / 2];
        curves.push({ p0x: p0[0], p0y: p0[1], p1x: p1[0], p1y: p1[1], p2x: p2[0], p2y: p2[1] });
    }
    return curves;
}

const FILL_SEGS = 14; // few, so Quadratic↔Linear is visibly different
const STROKE_SEGS = 16; // coarse + open, so caps AND joins are both clearly visible
const STROKE_GAP = 0.8; // radians trimmed from each end so the two open ends separate into clear space

/** The knot outline in the currently selected geometry (quadratic vs linear). */
function knotOutline(radiusScale = 1): QuadCurve[] {
    return state.geom === "linear" ? polygon(knotPoints(FILL_SEGS, radiusScale)) : knotQuads(FILL_SEGS, radiusScale);
}

/** An OPEN coarse polyline along the knot (a small arc trimmed from each end) so the stroked
 *  path has two free endpoints for caps and sharp interior corners for joins. */
function knotStrokePoints(): Vec2[] {
    const pts: Vec2[] = [];
    const t0 = STROKE_GAP;
    const t1 = Math.PI * 2 - STROKE_GAP;
    for (let i = 0; i <= STROKE_SEGS; i++) {
        pts.push(knotAt(t0 + (t1 - t0) * (i / STROKE_SEGS)));
    }
    return pts;
}

// ── Interactive flag state ────────────────────────────────────────────────────

// Dash patterns — alternating [on, off, on, off, ...] lengths in units of stroke width.
type DashPattern = "none" | "dash" | "dot" | "dashdot" | "dashdotdot" | "longshort" | "longshortdot";
const DASH_PATTERNS: Record<DashPattern, number[] | null> = {
    none: null,
    dash: [3, 2],
    dot: [0.15, 1.6],
    dashdot: [3, 1.5, 0.15, 1.5],
    dashdotdot: [3, 1.5, 0.15, 1.5, 0.15, 1.5],
    longshort: [3, 1.5, 1.2, 1.5],
    longshortdot: [3, 1.4, 1.2, 1.4, 0.15, 1.4],
};

const state = {
    path: "fill" as "fill" | "stroke" | "multicolor",
    fillRule: "nonzero" as "nonzero" | "evenodd",
    geom: "quadratic" as "quadratic" | "linear",
    gradient: "none" as "none" | "linear" | "radial",
    cap: "round" as Cap,
    join: "miter" as Join,
    dash: "none" as DashPattern,
    strokeWidth: 44,
};

// Slug feature-flag bit layout (mirrors packages/babylon-lite/src/text/glyph-storage.ts).
const GLYPH_FLAG_LINEAR = 0x0100;
const GLYPH_FLAG_EVENODD = 0x1000;
const GLYPH_STROKE_COUNT_SHIFT = 9;
const GLYPH_GRADIENT_TYPE_SHIFT = 13;
const GLYPH_FLAG_MULTICOLOR = 0x10000;

/** Build a fill gradient spanning the knot's bounds for the current gradient mode. */
function makeGradient(bounds: GlyphBounds): GlyphGradient | undefined {
    const cx = (bounds.xMin + bounds.xMax) / 2;
    const cy = (bounds.yMin + bounds.yMax) / 2;
    if (state.gradient === "linear") {
        return {
            type: "linear",
            p0: [bounds.xMin, cy],
            p1: [bounds.xMax, cy],
            color0: [0.98, 0.78, 0.2, 1],
            color1: [0.85, 0.15, 0.5, 1],
        };
    }
    if (state.gradient === "radial") {
        return {
            type: "radial",
            center: [cx, cy],
            radius: (bounds.xMax - bounds.xMin) / 2,
            color0: [1, 0.98, 0.9, 1],
            color1: [0.15, 0.3, 0.85, 1],
        };
    }
    return undefined;
}

interface BuiltGlyphs {
    inner: Map<number, GlyphCurves>;
    glyphs: PlacedGlyph[];
    /** Representative glyph-flag word (glyph #0) for the readout. */
    flags: number;
}

/** Re-pack the knot into a fresh glyph set for the current flag state. */
function buildGlyphs(): BuiltGlyphs {
    const inner = new Map<number, GlyphCurves>();
    const glyphs: PlacedGlyph[] = [];
    let id = 0;

    if (state.path === "stroke") {
        const dashPat = DASH_PATTERNS[state.dash];
        const runs = buildStroke(knotStrokePoints(), {
            width: state.strokeWidth,
            closed: false,
            cap: state.cap,
            join: state.join,
            dash: dashPat ? dashPat.map((m) => m * state.strokeWidth) : undefined,
        });
        let flags = 0;
        for (let i = 0; i < runs.length; i++) {
            const run = runs[i]!;
            inner.set(id, { glyphId: id, curves: run, bounds: boundsOf(run), strokeRun: run });
            glyphs.push({ glyphId: id, x: 0, y: 0, color: [0.15, 0.17, 0.2, 1] });
            if (i === 0) {
                flags = (run.length << GLYPH_STROKE_COUNT_SHIFT) | (state.geom === "linear" ? GLYPH_FLAG_LINEAR : 0);
            }
            id++;
        }
        return { inner, glyphs, flags };
    }

    if (state.path === "multicolor") {
        const layers: GlyphLayer[] = [
            { curves: knotOutline(1), color: [0.2, 0.3, 0.75] },
            { curves: knotOutline(0.6), color: [0.95, 0.55, 0.15] },
            { curves: circleQuads(CENTER, 70, 10), color: [0.97, 0.97, 0.98] },
        ];
        inner.set(id, { glyphId: id, curves: [], bounds: boundsOf(layers.flatMap((l) => l.curves)), layers });
        glyphs.push({ glyphId: id, x: 0, y: 0, color: [1, 1, 1, 1] });
        return { inner, glyphs, flags: GLYPH_FLAG_MULTICOLOR | (state.geom === "linear" ? GLYPH_FLAG_LINEAR : 0) };
    }

    // Fill path.
    const curves = knotOutline(1);
    const bounds = boundsOf(curves);
    const gradient = makeGradient(bounds);
    const gradType = state.gradient === "linear" ? 1 : state.gradient === "radial" ? 2 : 0;
    const color: RGBA = gradient ? [1, 1, 1, 1] : [0.2, 0.55, 0.95, 1];
    inner.set(id, {
        glyphId: id,
        curves,
        bounds,
        fillRule: state.fillRule === "evenodd" ? "evenodd" : "nonzero",
        linear: state.geom === "linear",
        gradient,
    });
    glyphs.push({ glyphId: id, x: 0, y: 0, color });
    let flags = 0;
    if (state.fillRule === "evenodd") {
        flags |= GLYPH_FLAG_EVENODD;
    }
    if (state.geom === "linear") {
        flags |= GLYPH_FLAG_LINEAR;
    }
    if (gradType !== 0) {
        flags |= gradType << GLYPH_GRADIENT_TYPE_SHIFT;
    }
    return { inner, glyphs, flags };
}

const CURVE_SET: CurveSetId = "knot";
const PPU = 0.55;

/** Update the greyed-out state of controls that don't apply to the current shader path, and
 *  refresh the flag-bit readout. */
function updateFlagReadout(flags: number): void {
    const fillActive = state.path === "fill";
    const strokeActive = state.path === "stroke";
    fillRuleSel.disabled = !fillActive;
    gradientSel.disabled = !fillActive;
    geomSel.disabled = strokeActive; // stroke works off the sampled polyline, not the curve type
    capSel.disabled = !strokeActive;
    joinSel.disabled = !strokeActive;
    dashSel.disabled = !strokeActive;
    strokeWidth.disabled = !strokeActive;

    const gradType = (flags >> GLYPH_GRADIENT_TYPE_SHIFT) & 0x7;
    const gradName = gradType === 0 ? "none" : gradType === 1 ? "linear" : "radial";
    const strokeCount = (flags >> GLYPH_STROKE_COUNT_SHIFT) & 0x7;
    const bit = (v: number): string => (v ? "1" : "0");
    flagsOut.textContent =
        `glyphFlags = 0x${flags.toString(16).toUpperCase().padStart(4, "0")}  (glyph #0)\n` +
        ` LINEAR      bit 8      = ${bit(flags & GLYPH_FLAG_LINEAR)}\n` +
        ` STROKE      bits 9-11  = ${strokeCount}${strokeActive ? " (seg count)" : ""}\n` +
        ` EVENODD     bit 12     = ${bit(flags & GLYPH_FLAG_EVENODD)}\n` +
        ` GRADIENT    bits 13-15 = ${gradType} (${gradName})\n` +
        ` MULTICOLOR  bit 16     = ${bit(flags & GLYPH_FLAG_MULTICOLOR)}`;
}

async function run(): Promise<void> {
    const engine = await createEngine(canvas);

    const first = buildGlyphs();
    let storage: GlyphStorage = createGlyphStorage(new Map([[CURVE_SET, first.inner]]));
    const data = createTextData(storage, [{ curveSet: CURVE_SET, glyphs: first.glyphs, pixelsPerFontUnit: PPU }]);

    const layer = createTextLayer(data, {
        positionPx: { x: window.innerWidth / 2, y: window.innerHeight / 2 + 160 },
        scale: 1,
        rotationRad: 0,
        opacity: 1,
    });

    const tr = createTextRenderer(engine, {
        layers: [layer],
        clearValue: { r: 0.9, g: 0.91, b: 0.93, a: 1 },
    });
    registerTextRenderer(tr);
    updateFlagReadout(first.flags);

    // Re-pack the knot with the current flags and hot-swap the storage on the same data/layer.
    // Dispose one generation behind so a texture can't be freed while a frame still references it.
    let prevStorage: GlyphStorage | null = null;
    const rebuild = (): void => {
        const built = buildGlyphs();
        const next = createGlyphStorage(new Map([[CURVE_SET, built.inner]]));
        updateTextData(data, { update: "reset", runs: [{ curveSet: CURVE_SET, glyphs: built.glyphs, pixelsPerFontUnit: PPU }], storage: next });
        if (prevStorage) {
            disposeGlyphStorage(prevStorage);
        }
        prevStorage = storage;
        storage = next;
        updateFlagReadout(built.flags);
    };

    pathSel.addEventListener("change", () => {
        state.path = pathSel.value as typeof state.path;
        rebuild();
    });
    fillRuleSel.addEventListener("change", () => {
        state.fillRule = fillRuleSel.value as typeof state.fillRule;
        rebuild();
    });
    geomSel.addEventListener("change", () => {
        state.geom = geomSel.value as typeof state.geom;
        rebuild();
    });
    gradientSel.addEventListener("change", () => {
        state.gradient = gradientSel.value as typeof state.gradient;
        rebuild();
    });
    capSel.addEventListener("change", () => {
        state.cap = capSel.value as typeof state.cap;
        rebuild();
    });
    joinSel.addEventListener("change", () => {
        state.join = joinSel.value as typeof state.join;
        rebuild();
    });
    dashSel.addEventListener("change", () => {
        state.dash = dashSel.value as DashPattern;
        rebuild();
    });
    strokeWidth.addEventListener("input", () => {
        state.strokeWidth = +strokeWidth.value;
        rebuild();
    });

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

    // Wheel-to-scale, anchored at the cursor so the point under the mouse stays put.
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
            const next = cur + (targetScale - cur) * 0.18;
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
