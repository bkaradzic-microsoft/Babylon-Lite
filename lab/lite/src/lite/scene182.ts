/** Scene 182 — Slug custom curves. Renders arbitrary vector shapes by handing our OWN
 *  quadratic-Bézier outlines straight to the Slug glyph pipeline — no font, no text-shaper.
 *
 *  The Slug fragment shader fills any closed outline made of quadratic Béziers (per-pixel
 *  coverage from spatial curve bands). Glyphs are just one source of such outlines; here we
 *  build the outlines by hand and pack them into a `GlyphStorage` curve set, exactly the way
 *  the font path does — proving the renderer is a general vector-fill engine.
 *
 *  Row 1 — five hand-built shapes, flat filled:
 *    • straight edges  → hexagon, star   (a line is a quadratic with the control at its midpoint)
 *    • true quadratics → circle          (8-arc circle approximation)
 *    • cubic Béziers   → heart           (converted with the public `cubicToQuadratics` helper)
 *    • quad corners    → rounded rect
 *
 *  Row 2 — the same five shapes, but showing effects that Slug supports natively yet this
 *  minimal fill-only renderer does not, synthesised here purely from filled geometry:
 *    • fill gradients  → each shape is sliced into many colour-lerped fill pieces
 *                        (convex slab-clip for a linear gradient; concentric scaled copies /
 *                         thin annuli for radial gradients).
 *    • stroke dashing  → each outline is walked by arc length and the "on" spans are stroked into
 *                        filled rectangles + join fillers + end caps. Each column uses a different
 *                        cap+join combo to show the styles: hexagon = square caps + miter joins,
 *                        star = triangle caps + bevel joins, heart = round caps + round joins,
 *                        rounded rect = flat caps + bevel joins, ring = round caps + round joins.
 *
 *  Row 3 — five even-odd shapes, using the pipeline's native `fillRule = "evenodd"`. Every column
 *  has overlapping or concentric contours wound the SAME way, so the even-odd rule empties the
 *  doubly-covered interior that the default nonzero rule would fill solid:
 *    • two overlapping hexagons (12-point star), pentagram ({5/2} self-intersecting star),
 *      heart frame, rounded-rect frame, and a two-circle ring.
 *
 *  Row 4 — Slug's stroke caps and joins, again synthesised from filled geometry: four horizontal
 *  bars with flat / square / round / triangle end caps, then three chevrons with miter / bevel /
 *  round joins. */

import {
    createEngine,
    startEngine,
    createGlyphStorage,
    createTextData,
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

type Vec2 = readonly [number, number];
type RGBA = [number, number, number, number];

/** A colour-filled piece of geometry: one closed outline drawn in one flat colour. Gradients
 *  and strokes are just many of these composited by the renderer (premultiplied src-over). */
interface Piece {
    curves: QuadCurve[];
    color: RGBA;
}

/** Axis-aligned bounds from every control point of a curve list. Slug uses these to size the
 *  render quad and partition curves into spatial bands, so they must enclose all control points. */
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

/** Bundle a set of curves into a `GlyphCurves` (the per-shape input to a curve set). */
function shape(glyphId: number, curves: QuadCurve[]): GlyphCurves {
    return { glyphId, curves, bounds: boundsOf(curves) };
}

/** A straight line as a degenerate quadratic (control point at the segment midpoint). */
function line(a: Vec2, b: Vec2): QuadCurve {
    return { p0x: a[0], p0y: a[1], p1x: (a[0] + b[0]) * 0.5, p1y: (a[1] + b[1]) * 0.5, p2x: b[0], p2y: b[1] };
}

/** Close a ring of vertices with straight edges (used for polygonal outlines). */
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

/** Vertices of an m-point star alternating between outer and inner radii (rotated by `rot0`). */
function star(c: Vec2, rOuter: number, rInner: number, m: number, rot0 = 0): Vec2[] {
    const pts: Vec2[] = [];
    for (let i = 0; i < m * 2; i++) {
        const a = -Math.PI / 2 + rot0 + (i / (m * 2)) * Math.PI * 2;
        const r = i % 2 === 0 ? rOuter : rInner;
        pts.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]);
    }
    return pts;
}

/** Vertex path of a {n/step} star polygon, visiting every `step`-th vertex of a regular n-gon.
 *  When step > 1 the path self-intersects, so the even-odd rule empties its central region. */
function starPolygonPath(c: Vec2, r: number, n: number, step: number, rot0: number): Vec2[] {
    const pts: Vec2[] = [];
    for (let i = 0; i < n; i++) {
        const a = rot0 + (((i * step) % n) / n) * Math.PI * 2;
        pts.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]);
    }
    return pts;
}

/** Circle approximated by `n` quadratic arcs. `dir` is +1 for CCW, -1 for CW (a hole must be
 *  wound opposite to its enclosing contour so their signed coverages cancel inside the hole).
 *  Arc endpoints are phase-shifted by half a step so none land on the cardinal axes (x=cx / y=cy).
 *  A vertex sitting exactly on y=cy makes `(vertex.y - renderCoord.y)` land on 0.0 for the pixel
 *  row through the centre, which trips the shader's `y < 0` root tie-break under stricter FP
 *  (e.g. Firefox WebGPU) and leaves a 1px seam at 3-o'clock; the offset keeps every vertex on an
 *  off-grid y that no pixel row hits exactly. */
function circleQuads(c: Vec2, r: number, n: number, dir: 1 | -1): QuadCurve[] {
    const curves: QuadCurve[] = [];
    const step = (dir * Math.PI * 2) / n;
    for (let i = 0; i < n; i++) {
        const a0 = (i + 0.5) * step;
        const a1 = (i + 1.5) * step;
        const am = (a0 + a1) * 0.5;
        const rc = r / Math.cos(Math.abs(step) * 0.5); // tangent-intersection radius for the control point
        curves.push({
            p0x: c[0] + r * Math.cos(a0),
            p0y: c[1] + r * Math.sin(a0),
            p1x: c[0] + rc * Math.cos(am),
            p1y: c[1] + rc * Math.sin(am),
            p2x: c[0] + r * Math.cos(a1),
            p2y: c[1] + r * Math.sin(a1),
        });
    }
    return curves;
}

/** Rounded rectangle: straight edges joined by one quadratic per corner (control at the corner). */
function roundedRect(x0: number, y0: number, x1: number, y1: number, rr: number): QuadCurve[] {
    const corner = (px: number, py: number, cx: number, cy: number, qx: number, qy: number): QuadCurve => ({ p0x: px, p0y: py, p1x: cx, p1y: cy, p2x: qx, p2y: qy });
    return [
        line([x0 + rr, y0], [x1 - rr, y0]),
        corner(x1 - rr, y0, x1, y0, x1, y0 + rr),
        line([x1, y0 + rr], [x1, y1 - rr]),
        corner(x1, y1 - rr, x1, y1, x1 - rr, y1),
        line([x1 - rr, y1], [x0 + rr, y1]),
        corner(x0 + rr, y1, x0, y1, x0, y1 - rr),
        line([x0, y1 - rr], [x0, y0 + rr]),
        corner(x0, y0 + rr, x0, y0, x0 + rr, y0),
    ];
}

/** Heart from four cubic Béziers (authored y-down in a 100×100 box, flipped to y-up + scaled to
 *  1000), each cubic split into two quadratics via the public `cubicToQuadratics` helper. */
function heart(): QuadCurve[] {
    // y-up remap of a classic SVG heart path.
    const fx = (x: number): number => x * 10;
    const fy = (y: number): number => (100 - y) * 10;
    // [c1x, c1y, c2x, c2y, endx, endy] cubic segments, starting at (50, 30).
    const segs: number[][] = [
        [20, 0, 0, 25, 0, 45],
        [0, 70, 30, 80, 50, 100],
        [70, 80, 100, 70, 100, 45],
        [100, 25, 80, 0, 50, 30],
    ];
    const curves: QuadCurve[] = [];
    let cx = fx(50);
    let cy = fy(30);
    for (const [c1x, c1y, c2x, c2y, ex, ey] of segs) {
        const [q1, q2] = cubicToQuadratics(cx, cy, fx(c1x!), fy(c1y!), fx(c2x!), fy(c2y!), fx(ex!), fy(ey!));
        curves.push(q1, q2);
        cx = fx(ex!);
        cy = fy(ey!);
    }
    return curves;
}

// ── Gradient + stroke toolkit ───────────────────────────────────────────────────────────────
// Everything below turns "effects" into plain filled `Piece`s so the fill-only renderer can
// composite them: linear/radial gradients as many colour-lerped slices; dashed strokes as
// filled rectangles + round joins.

function lerp(a: number, b: number, t: number): number {
    return a + (b - a) * t;
}

function lerpColor(a: RGBA, b: RGBA, t: number): RGBA {
    return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t), lerp(a[3], b[3], t)];
}

function centroid(b: GlyphBounds): Vec2 {
    return [(b.xMin + b.xMax) * 0.5, (b.yMin + b.yMax) * 0.5];
}

/** Uniformly scale every control point of a curve list about `c` (used for concentric copies). */
function scaleCurves(curves: readonly QuadCurve[], c: Vec2, s: number): QuadCurve[] {
    const f = (x: number, o: number): number => o + (x - o) * s;
    return curves.map((q) => ({
        p0x: f(q.p0x, c[0]),
        p0y: f(q.p0y, c[1]),
        p1x: f(q.p1x, c[0]),
        p1y: f(q.p1y, c[1]),
        p2x: f(q.p2x, c[0]),
        p2y: f(q.p2y, c[1]),
    }));
}

/** Clip a polygon to the half-plane where dot(x - a, n) ≤ 0 (Sutherland–Hodgman, single plane). */
function clipHalfPlane(poly: readonly Vec2[], a: Vec2, n: Vec2): Vec2[] {
    const out: Vec2[] = [];
    const side = (p: Vec2): number => (p[0] - a[0]) * n[0] + (p[1] - a[1]) * n[1];
    const cross = (p: Vec2, q: Vec2): Vec2 => {
        const dp = side(p);
        const t = dp / (dp - side(q));
        return [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
    };
    for (let i = 0; i < poly.length; i++) {
        const cur = poly[i]!;
        const prev = poly[(i + poly.length - 1) % poly.length]!;
        const curIn = side(cur) <= 1e-9;
        const prevIn = side(prev) <= 1e-9;
        if (curIn) {
            if (!prevIn) {
                out.push(cross(prev, cur));
            }
            out.push(cur);
        } else if (prevIn) {
            out.push(cross(prev, cur));
        }
    }
    return out;
}

/** Linear gradient over a CONVEX polygon: slice it into `bands` slabs perpendicular to the
 *  p0→p1 axis and fill each slab with the colour lerped at its midpoint. */
function linearGradient(polyPts: readonly Vec2[], p0: Vec2, p1: Vec2, c0: RGBA, c1: RGBA, bands: number, out: Piece[]): void {
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const len = Math.hypot(dx, dy);
    const ux = dx / len;
    const uy = dy / len;
    for (let k = 0; k < bands; k++) {
        const t0 = k / bands;
        const t1 = (k + 1) / bands;
        const a0: Vec2 = [p0[0] + ux * t0 * len, p0[1] + uy * t0 * len];
        // Extend the far plane half a band so neighbouring slabs overlap, hiding AA seams
        // (later, opaque slabs simply composite over the sliver of the previous one).
        const t1e = Math.min(1, t1 + 0.5 / bands);
        const a1: Vec2 = [p0[0] + ux * t1e * len, p0[1] + uy * t1e * len];
        // keep the slab: dot(x - a0, u) ≥ 0  AND  dot(x - a1, u) ≤ 0
        let poly = clipHalfPlane(polyPts, a0, [-ux, -uy]);
        if (poly.length < 3) {
            continue;
        }
        poly = clipHalfPlane(poly, a1, [ux, uy]);
        if (poly.length >= 3) {
            out.push({ curves: polygon(poly), color: lerpColor(c0, c1, (t0 + t1) * 0.5) });
        }
    }
}

/** Radial gradient for a solid (hole-free) shape: draw concentric scaled copies of its outline
 *  from full size (edge colour) down to a point (centre colour), largest first so the painter's
 *  order yields a smooth centre-out blend. */
function radialGradientSolid(base: readonly QuadCurve[], center: Vec2, cCenter: RGBA, cEdge: RGBA, bands: number, out: Piece[]): void {
    for (let k = bands; k >= 1; k--) {
        const s = k / bands;
        out.push({ curves: scaleCurves(base, center, s), color: lerpColor(cCenter, cEdge, s) });
    }
}

/** Radial gradient for an annulus (the ring): draw nested SOLID annuli that all share the fixed
 *  inner hole radius, from the full outer radius (edge colour) down to the hole (inner colour),
 *  largest first. Each annulus is opaque over the previous one's interior, so only a single AA
 *  edge is ever exposed — no abutting-edge seams — while the central hole is preserved. */
function radialGradientAnnulus(center: Vec2, rInner: number, rOuter: number, cInner: RGBA, cOuter: RGBA, bands: number, out: Piece[]): void {
    for (let k = bands; k >= 1; k--) {
        const r = lerp(rInner, rOuter, k / bands); // outer radius, large → small
        out.push({
            curves: [...circleQuads(center, r, 24, 1), ...circleQuads(center, rInner, 24, -1)],
            color: lerpColor(cInner, cOuter, k / bands),
        });
    }
}

/** Sample a closed quadratic contour into a polyline of points (~`step` units apart). */
function contourPoints(curves: readonly QuadCurve[], step: number): Vec2[] {
    const pts: Vec2[] = [];
    for (const c of curves) {
        const len = Math.hypot(c.p1x - c.p0x, c.p1y - c.p0y) + Math.hypot(c.p2x - c.p1x, c.p2y - c.p1y);
        const n = Math.max(1, Math.ceil(len / step));
        for (let i = 0; i < n; i++) {
            const t = i / n;
            const u = 1 - t;
            pts.push([u * u * c.p0x + 2 * u * t * c.p1x + t * t * c.p2x, u * u * c.p0y + 2 * u * t * c.p1y + t * t * c.p2y]);
        }
    }
    return pts;
}

/** Reverse a closed quadratic contour (reverse the curve order + swap each curve's endpoints),
 *  which flips its winding direction. */
function reverseContour(curves: readonly QuadCurve[]): QuadCurve[] {
    const rev: QuadCurve[] = [];
    for (let i = curves.length - 1; i >= 0; i--) {
        const c = curves[i]!;
        rev.push({ p0x: c.p2x, p0y: c.p2y, p1x: c.p1x, p1y: c.p1y, p2x: c.p0x, p2y: c.p0y });
    }
    return rev;
}

/** Twice the signed area of a contour (its sign = winding direction), from the on-curve endpoints. */
function contourArea2(curves: readonly QuadCurve[]): number {
    let a = 0;
    for (const c of curves) {
        a += c.p0x * c.p2y - c.p2x * c.p0y;
    }
    return a;
}

/** Merge several same-colour, single-contour filled pieces into ONE glyph so the coverage shader
 *  unions them in a single pass. Every contour is re-wound to the same (positive) direction; with
 *  non-zero winding the overlaps stack (coverage clamps to 1) and any shared/abutting edge is
 *  traversed in opposite directions by its two contours, so the two contributions cancel and the
 *  edge dissolves. Compositing each sub-shape as its OWN glyph instead leaves a thin anti-aliased
 *  seam where two opaque pieces meet (the row-4 cap junctions and the dash joins showed faint
 *  see-through lines) because two 50%-covered edges blend to 75%, not 100%. */
function mergeContours(pieces: readonly Piece[], color: RGBA): Piece {
    const curves: QuadCurve[] = [];
    for (const p of pieces) {
        curves.push(...(contourArea2(p.curves) >= 0 ? p.curves : reverseContour(p.curves)));
    }
    return { curves, color };
}

/** Add the end-cap geometry for a dash/polyline end at `end`, with `dir` the OUTWARD unit direction
 *  (pointing away from the stroke body). flat = nothing; square extends a half-width rectangle;
 *  round adds a disc; triangle adds a spike of length hw. */
function addCap(end: Vec2, dir: Vec2, hw: number, cap: StrokeCap, color: RGBA, parts: Piece[]): void {
    if (cap === "flat") {
        return;
    }
    const nx = -dir[1] * hw;
    const ny = dir[0] * hw;
    const ex = dir[0] * hw;
    const ey = dir[1] * hw;
    if (cap === "round") {
        parts.push({ curves: circleQuads(end, hw, 8, 1), color });
    } else if (cap === "square") {
        parts.push({
            curves: polygon([
                [end[0] + nx, end[1] + ny],
                [end[0] + nx + ex, end[1] + ny + ey],
                [end[0] - nx + ex, end[1] - ny + ey],
                [end[0] - nx, end[1] - ny],
            ]),
            color,
        });
    } else {
        parts.push({ curves: polygon([[end[0] + nx, end[1] + ny], [end[0] + ex, end[1] + ey], [end[0] - nx, end[1] - ny]]), color });
    }
}

/** Add the join geometry filling the outer wedge at interior vertex `v` between incoming direction
 *  `u1` and outgoing `u2`. round = disc; bevel = a chamfer triangle; miter = the sharp spike (capped
 *  by a miter limit, falling back to a bevel on very sharp turns so it can't shoot off to infinity). */
function addJoin(v: Vec2, u1: Vec2, u2: Vec2, hw: number, join: StrokeJoin, color: RGBA, parts: Piece[]): void {
    if (join === "round") {
        parts.push({ curves: circleQuads(v, hw, 8, 1), color });
        return;
    }
    const n1: Vec2 = [-u1[1] * hw, u1[0] * hw];
    const n2: Vec2 = [-u2[1] * hw, u2[0] * hw];
    const s = u1[0] * u2[1] - u1[1] * u2[0] < 0 ? 1 : -1; // outer side of the bend
    const o1: Vec2 = [v[0] + s * n1[0], v[1] + s * n1[1]];
    const o2: Vec2 = [v[0] + s * n2[0], v[1] + s * n2[1]];
    if (join === "bevel") {
        parts.push({ curves: polygon([v, o1, o2]), color });
        return;
    }
    const apex = lineIntersect(o1, u1, o2, u2);
    if (Math.hypot(apex[0] - v[0], apex[1] - v[1]) > hw * 4) {
        parts.push({ curves: polygon([v, o1, o2]), color }); // miter limit exceeded → bevel
    } else {
        parts.push({ curves: polygon([v, o1, apex, o2]), color });
    }
}

/** Stroke an OPEN polyline into filled geometry: a plain rectangle per segment, a `join` filler at
 *  each interior vertex, and a `cap` at the two ends. All pieces are merged into ONE glyph
 *  (mergeContours) so the coverage shader unions them in a single pass — no anti-aliased seam between
 *  abutting rectangles or where a join/cap meets a rectangle. */
function strokePolyline(poly: readonly Vec2[], hw: number, color: RGBA, out: Piece[], cap: StrokeCap = "flat", join: StrokeJoin = "round"): void {
    const parts: Piece[] = [];
    const last = poly.length - 1;
    if (last < 1) {
        return;
    }
    for (let i = 0; i < last; i++) {
        const a = poly[i]!;
        const b = poly[i + 1]!;
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const len = Math.hypot(dx, dy);
        if (len < 1e-4) {
            continue;
        }
        const nx = (-dy / len) * hw;
        const ny = (dx / len) * hw;
        parts.push({
            curves: polygon([
                [a[0] + nx, a[1] + ny],
                [b[0] + nx, b[1] + ny],
                [b[0] - nx, b[1] - ny],
                [a[0] - nx, a[1] - ny],
            ]),
            color,
        });
    }
    for (let i = 1; i < last; i++) {
        const u1 = unit([poly[i]![0] - poly[i - 1]![0], poly[i]![1] - poly[i - 1]![1]]);
        const u2 = unit([poly[i + 1]![0] - poly[i]![0], poly[i + 1]![1] - poly[i]![1]]);
        addJoin(poly[i]!, u1, u2, hw, join, color, parts);
    }
    addCap(poly[0]!, unit([poly[0]![0] - poly[1]![0], poly[0]![1] - poly[1]![1]]), hw, cap, color, parts);
    addCap(poly[last]!, unit([poly[last]![0] - poly[last - 1]![0], poly[last]![1] - poly[last - 1]![1]]), hw, cap, color, parts);
    if (parts.length > 0) {
        out.push(mergeContours(parts, color));
    }
}

/** Dash a closed contour: walk it by arc length and stroke every "on" span (length ≈`dash`,
 *  skipping `gap`), following the outline's vertices/curvature within each dash. The period is
 *  rounded so a whole number of dashes fits the perimeter exactly — the pattern closes on the loop
 *  with no tiny leftover dash doubling up over the start seam. Interior contour vertices within `hw`
 *  (arc length) of either butt cap are skipped so their round join disc can't protrude PAST the flat
 *  cap and stick out as a bump/whisker at the dash end (which happened wherever a dash boundary
 *  landed right next to a sampled vertex). */
function dashContour(pts: readonly Vec2[], dash: number, gap: number, hw: number, color: RGBA, out: Piece[], cap: StrokeCap = "flat", join: StrokeJoin = "round"): void {
    const n = pts.length;
    const seg: number[] = [];
    const cum: number[] = [];
    let perimeter = 0;
    for (let i = 0; i < n; i++) {
        cum.push(perimeter);
        const a = pts[i]!;
        const b = pts[(i + 1) % n]!;
        const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
        seg.push(l);
        perimeter += l;
    }
    const at = (L: number): Vec2 => {
        L = ((L % perimeter) + perimeter) % perimeter;
        let i = 0;
        while (i < n - 1 && L > cum[i + 1]!) {
            i++;
        }
        const a = pts[i]!;
        const b = pts[(i + 1) % n]!;
        const t = seg[i]! > 0 ? (L - cum[i]!) / seg[i]! : 0;
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    };
    const reps = Math.max(1, Math.round(perimeter / (dash + gap)));
    const period = perimeter / reps; // even period → the dash pattern closes exactly on the loop
    const on = Math.min(dash, period); // keep the requested dash length (clamped to the period)
    const margin = hw; // keep join discs at least hw from the butt caps so they don't protrude
    for (let k = 0; k < reps; k++) {
        const start = k * period;
        const end = start + on;
        const poly: Vec2[] = [at(start)];
        for (let i = 0; i < n; i++) {
            if (cum[i]! > start + margin && cum[i]! < end - margin) {
                poly.push(pts[i]!);
            }
        }
        poly.push(at(end));
        strokePolyline(poly, hw, color, out, cap, join);
    }
}

// ── Stroke cap & join demo (row 4) ──────────────────────────────────────────────────────────
// Slug supports flat/square/round/triangle caps and miter/bevel/round joins. This minimal
// fill-only renderer has none of that, so each sample is synthesised from filled geometry, the
// same way the dashed strokes above are: one core rectangle plus a small extra piece per end/corner.

type StrokeCap = "flat" | "square" | "round" | "triangle";
type StrokeJoin = "miter" | "bevel" | "round";

const STROKE_DEMO: RGBA = [0.12, 0.13, 0.17, 1]; // dark ink, matches the dashed outlines
const CAP_HW = 44; // stroke half-width for the cap/join samples
const CAP_HL = 175; // half-length of the cap sample bars

function unit(v: Vec2): Vec2 {
    const l = Math.hypot(v[0], v[1]) || 1;
    return [v[0] / l, v[1] / l];
}

/** Intersection of the two lines through p (dir d) and q (dir e). Used for the miter apex. */
function lineIntersect(p: Vec2, d: Vec2, q: Vec2, e: Vec2): Vec2 {
    const denom = d[0] * e[1] - d[1] * e[0] || 1e-6;
    const t = ((q[0] - p[0]) * e[1] - (q[1] - p[1]) * e[0]) / denom;
    return [p[0] + d[0] * t, p[1] + d[1] * t];
}

/** A horizontal bar centred at CENTER, showing one end-cap style at both ends — just a two-point
 *  polyline stroked with that cap (strokePolyline merges the core rectangle + caps into one glyph). */
function capPieces(cap: StrokeCap): Piece[] {
    const out: Piece[] = [];
    strokePolyline([[CENTER[0] - CAP_HL, CENTER[1]], [CENTER[0] + CAP_HL, CENTER[1]]], CAP_HW, STROKE_DEMO, out, cap);
    return out;
}

/** A chevron (^) centred at CENTER, showing one join style at the apex — a three-point polyline
 *  stroked with flat caps and that join (strokePolyline merges the two arms + join into one glyph). */
function joinPieces(join: StrokeJoin): Piece[] {
    const out: Piece[] = [];
    const v: Vec2 = [CENTER[0], CENTER[1] - 135]; // apex (top)
    const l: Vec2 = [CENTER[0] - 170, CENTER[1] + 135];
    const r: Vec2 = [CENTER[0] + 170, CENTER[1] + 135];
    strokePolyline([l, v, r], CAP_HW, STROKE_DEMO, out, "flat", join);
    return out;
}

// ── Scene geometry ──────────────────────────────────────────────────────────────────────────

const CENTER: Vec2 = [500, 500];

// Row 1: five hand-built shapes, flat filled, keyed by glyph id 0..4.
const hexPts = regularPolygon(CENTER, 480, 6, Math.PI / 2); // hexagon rotated 90° clockwise
const starPts = star(CENTER, 500, 210, 5, Math.PI); // 5-point star rotated 180° clockwise
const heartCurves = heart();
const rrCurves = roundedRect(40, 120, 960, 880, 240);

const flatShapes: GlyphCurves[] = [
    shape(0, polygon(hexPts)),
    shape(1, polygon(starPts)),
    shape(2, heartCurves),
    shape(3, rrCurves),
    shape(4, circleQuads(CENTER, 480, 8, 1)),
];

const flatColors: RGBA[] = [
    [1.0, 0.6, 0.1, 1], // hexagon — orange
    [1.0, 0.82, 0.2, 1], // star — gold
    [0.92, 0.16, 0.22, 1], // heart — red
    [0.16, 0.72, 0.66, 1], // rounded rect — teal
    [0.28, 0.52, 0.96, 1], // ring — blue
];

const DASH: RGBA = [0.12, 0.13, 0.17, 1];
const DASH_ON = 120;
const DASH_OFF = 80;
const DASH_HW = 20;

// Row 3: five even-odd shapes. Each column has overlapping or concentric contours wound the SAME
// way, so the native even-odd fill rule (GlyphCurves.fillRule = "evenodd") leaves the doubly-covered
// interior empty — a hole the nonzero rule would instead fill solid.
const evenOddShapes: { curves: QuadCurve[]; color: RGBA }[] = [
    {
        // two overlapping hexagons (one rotated 30°); even-odd empties the central dodecagon → 12-point star.
        curves: [
            ...polygon(regularPolygon(CENTER, 480, 6, 0)),
            ...polygon(regularPolygon(CENTER, 480, 6, Math.PI / 6)),
        ],
        color: [0.55, 0.35, 0.85, 1], // purple
    },
    {
        // pentagram — a self-intersecting {5/2} star (point-up, matching the stars above); even-odd empties the inner pentagon.
        curves: polygon(starPolygonPath(CENTER, 500, 5, 2, Math.PI / 2)),
        color: [1.0, 0.82, 0.2, 1], // gold
    },
    {
        // heart frame — a heart with a concentric smaller heart; even-odd fills only the band.
        curves: [...heartCurves, ...scaleCurves(heartCurves, centroid(boundsOf(heartCurves)), 0.55)],
        color: [0.92, 0.16, 0.22, 1], // red
    },
    {
        // rounded-rect frame — outer + concentric inner rect; even-odd fills only the border.
        curves: [...rrCurves, ...scaleCurves(rrCurves, CENTER, 0.55)],
        color: [0.16, 0.72, 0.66, 1], // teal
    },
    {
        // ring — two same-wound circles; even-odd empties the middle (nonzero would fill it solid).
        curves: [...circleQuads(CENTER, 480, 8, 1), ...circleQuads(CENTER, 250, 8, 1)],
        color: [0.28, 0.52, 0.96, 1], // blue
    },
];

/** Build the row-2 pieces (gradient fill + dashed outline) for one shape column. Each column uses a
 *  different dash cap + join combination to show the stroke styles the pipeline supports. */
function decoratedPieces(index: number): Piece[] {
    const out: Piece[] = [];
    switch (index) {
        case 0: {
            // hexagon — linear gradient (orange → yellow); dashes: square caps + miter joins.
            linearGradient(hexPts, [20, 500], [980, 500], [1, 0.55, 0.1, 1], [1, 0.86, 0.2, 1], 40, out);
            dashContour(contourPoints(polygon(hexPts), 40), DASH_ON, DASH_OFF, DASH_HW, DASH, out, "square", "miter");
            break;
        }
        case 1: {
            // star — radial gradient (gold centre → orange edge); dashes: triangle caps + bevel joins.
            radialGradientSolid(polygon(starPts), CENTER, [1, 0.92, 0.45, 1], [0.95, 0.5, 0.05, 1], 44, out);
            dashContour(contourPoints(polygon(starPts), 40), DASH_ON, DASH_OFF, DASH_HW, DASH, out, "triangle", "bevel");
            break;
        }
        case 2: {
            // heart — radial gradient (bright red centre → deep red edge); dashes: round caps + round joins.
            radialGradientSolid(heartCurves, centroid(boundsOf(heartCurves)), [1, 0.45, 0.5, 1], [0.7, 0.05, 0.15, 1], 44, out);
            dashContour(contourPoints(heartCurves, 30), DASH_ON, DASH_OFF, DASH_HW, DASH, out, "round", "round");
            break;
        }
        case 3: {
            // rounded rect — radial gradient (white centre → red edge); dashes: flat (butt) caps + bevel joins.
            radialGradientSolid(rrCurves, CENTER, [1, 0.97, 0.9, 1], [0.9, 0.2, 0.15, 1], 44, out);
            dashContour(contourPoints(rrCurves, 35), DASH_ON, DASH_OFF, DASH_HW, DASH, out, "flat", "bevel");
            break;
        }
        default: {
            // ring — radial gradient (cyan inner → blue outer); dash both contours with round caps + joins.
            radialGradientAnnulus(CENTER, 250, 480, [0.55, 0.85, 1, 1], [0.15, 0.35, 0.9, 1], 36, out);
            dashContour(contourPoints(circleQuads(CENTER, 480, 8, 1), 40), DASH_ON, DASH_OFF, DASH_HW, DASH, out, "round", "round");
            dashContour(contourPoints(circleQuads(CENTER, 250, 8, 1), 40), DASH_ON, DASH_OFF, DASH_HW, DASH, out, "round", "round");
            break;
        }
    }
    return out;
}

async function run(): Promise<void> {
    const engine = await createEngine(canvas);

    const CURVE_SET: CurveSetId = "shapes";
    const inner = new Map<number, GlyphCurves>();
    for (const s of flatShapes) {
        inner.set(s.glyphId, s);
    }

    const ppu = 0.15;
    const spacing = 175;
    const spanCenter = ((flatShapes.length - 1) * spacing) / 2;
    const rowTopY = 255; // row 1 pen y (flat shapes)
    const rowMidY = 85; // row 2 pen y (gradient + dashed)
    const rowBotY = -85; // row 3 pen y (even-odd)
    const rowCapsY = -255; // row 4 pen y (stroke caps + joins)

    // Row 1: reuse the flat shape glyphs.
    const glyphs: PlacedGlyph[] = flatShapes.map((s, i) => ({
        glyphId: s.glyphId,
        x: i * spacing - spanCenter,
        y: rowTopY,
        color: flatColors[i],
    }));

    // Row 2: every gradient slice / dash rectangle is its own tiny glyph, placed at the same
    // column pen with its own colour. Ids continue past the five flat shapes.
    let nextId = flatShapes.length;
    for (let i = 0; i < flatShapes.length; i++) {
        const penX = i * spacing - spanCenter;
        for (const piece of decoratedPieces(i)) {
            const id = nextId++;
            inner.set(id, shape(id, piece.curves));
            glyphs.push({ glyphId: id, x: penX, y: rowMidY, color: piece.color });
        }
    }

    // Row 3: one even-odd glyph per column (native fillRule = "evenodd").
    for (let i = 0; i < evenOddShapes.length; i++) {
        const eo = evenOddShapes[i]!;
        const id = nextId++;
        inner.set(id, { glyphId: id, curves: eo.curves, bounds: boundsOf(eo.curves), fillRule: "evenodd" });
        glyphs.push({ glyphId: id, x: i * spacing - spanCenter, y: rowBotY, color: eo.color });
    }

    // Row 4: four stroke caps (left group) and three stroke joins (right group), each sample built
    // from filled geometry and placed as its own tiny glyph at a custom pen x.
    const capStyles: StrokeCap[] = ["flat", "square", "round", "triangle"];
    const joinStyles: StrokeJoin[] = ["miter", "bevel", "round"];
    const capXs = [-350, -250, -150, -50];
    const joinXs = [90, 220, 350];
    const placeSamples = (xs: number[], pieces: (i: number) => Piece[]): void => {
        for (let i = 0; i < xs.length; i++) {
            for (const piece of pieces(i)) {
                const id = nextId++;
                inner.set(id, shape(id, piece.curves));
                glyphs.push({ glyphId: id, x: xs[i]!, y: rowCapsY, color: piece.color });
            }
        }
    };
    placeSamples(capXs, (i) => capPieces(capStyles[i]!));
    placeSamples(joinXs, (i) => joinPieces(joinStyles[i]!));

    const curveMap = new Map<CurveSetId, Map<number, GlyphCurves>>([[CURVE_SET, inner]]);
    const storage = createGlyphStorage(curveMap);
    const run: GlyphRun = { curveSet: CURVE_SET, glyphs, pixelsPerFontUnit: ppu };
    const data = createTextData(storage, [run]);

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
