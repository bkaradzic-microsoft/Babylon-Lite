/** Glyph storage: per-curve-set CPU outline catalog plus the GPU atlas packed from it.
 *
 *  Layered:
 *    - `GlyphStorage` is the opaque public handle. Holds one or more curve-sets keyed by
 *      `CurveSetId` (typically a font family name). Each curve-set owns its glyph
 *      outlines plus the `SharedAtlas` packed from them.
 *    - `SharedAtlas` is the CPU staging: two `rgba32float`-shaped `Float32Array`s holding
 *      quadratic curve control points and per-band curve-index lists, both append-only.
 *    - Atlas packing (`packAppendGlyph`) and spatial-band partitioning (`buildGlyphBands`)
 *      live here as internal helpers — they implement the storage's invariants and are
 *      not callable from outside the module.
 *    - GPU creation/upload (`SharedAtlasGpu`, `ensureSharedAtlasGpu`) lives in
 *      `_gpu/text-textures.ts`; the shared types are exported from here. GPU teardown
 *      is performed inline in `disposeGlyphStorage` to avoid a circular import edge.
 *
 *  Lifetime is caller-owned (matches `Texture2D` semantics):
 *    - `createGlyphStorage(initial?)` allocates a fresh storage, optionally seeded.
 *    - `updateGlyphStorage(storage, curveSetId, curves)` adds glyphs (creating the
 *      curve-set on demand). Glyph ids already present are skipped.
 *    - `disposeGlyphStorage(storage)` releases every atlas. The caller must ensure no
 *      `TextData` is still drawing from it — using a disposed storage is undefined
 *      behavior. Idempotent.
 */

declare const glyphStorageBrand: unique symbol;

// ─── Glyph outline geometry (public value types) ──────────────────────
//
// These describe the input contract for `updateGlyphStorage` /
// `createGlyphStorage`. Live here (not with the default extraction module) so a
// caller bringing their own outline source (DirectWrite, FreeType, hand-rolled)
// can produce `GlyphCurves` values without importing `glyph-extraction.ts` or
// pulling `text-shaper` into their bundle.

/** Quadratic Bézier curve describing one segment of a glyph outline in font units. */
export type QuadCurve = {
    readonly p0x: number;
    readonly p0y: number;
    readonly p1x: number;
    readonly p1y: number;
    readonly p2x: number;
    readonly p2y: number;
};

/** Axis-aligned glyph extents in font units, used to size the rendered quad and spatial curve bands. */
export type GlyphBounds = {
    readonly xMin: number;
    readonly yMin: number;
    readonly xMax: number;
    readonly yMax: number;
};

/** Fill rule used to resolve overlapping / nested contours of a glyph outline.
 *  - `"nonzero"` (default): a pixel is inside when the signed winding number is non-zero.
 *    Nested holes must be wound opposite their enclosing contour.
 *  - `"evenodd"`: a pixel is inside when it is crossed an odd number of times, regardless of
 *    winding direction. Lets overlapping same-wound contours punch holes (SVG `fill-rule`). */
export type GlyphFillRule = "nonzero" | "evenodd";

/** A fill gradient multiplied over a glyph's coverage in the shader (evaluated in the glyph's
 *  own font-unit space, i.e. the same coordinates as its `curves`).
 *  - `"linear"`: colour ramps from `color0` at `p0` to `color1` at `p1` along the p0→p1 axis.
 *  - `"radial"`: colour ramps from `color0` at `center` to `color1` at `radius` (and beyond). */
export type GlyphGradient =
    | {
          readonly type: "linear";
          readonly p0: readonly [number, number];
          readonly p1: readonly [number, number];
          readonly color0: readonly [number, number, number, number];
          readonly color1: readonly [number, number, number, number];
      }
    | {
          readonly type: "radial";
          readonly center: readonly [number, number];
          readonly radius: number;
          readonly color0: readonly [number, number, number, number];
          readonly color1: readonly [number, number, number, number];
      };

/** One colour layer of a MULTICOLOR glyph: an outline plus an sRGB colour (0..1). Layers are
 *  composited bottom → top, mirroring COLR/CPAL colour-glyph layering. */
export type GlyphLayer = {
    readonly curves: readonly QuadCurve[];
    readonly color: readonly [number, number, number];
};

/** Complete outline data for one glyph id, ready to be packed into a `GlyphStorage` atlas. */
export type GlyphCurves = {
    readonly glyphId: number;
    readonly curves: readonly QuadCurve[];
    readonly bounds: GlyphBounds;
    /** Fill rule for resolving overlapping/nested contours. Defaults to `"nonzero"`. */
    readonly fillRule?: GlyphFillRule;
    /** When true the outline is treated as straight line segments (each curve's p0→p2, the
     *  control point p1 ignored) using the shader's cheaper linear-coverage path. Defaults to
     *  false (quadratic Béziers). */
    readonly linear?: boolean;
    /** Optional fill gradient multiplied over the glyph colour by the shader. */
    readonly gradient?: GlyphGradient;
    /** Optional colour layers (COLR-style). When present the glyph renders as a stack of these
     *  layers (each with its own colour), sharing one band grid; `curves` is then ignored. */
    readonly layers?: readonly GlyphLayer[];
    /** Optional closed contiguous quadratic run (a CPU-stroked outline) rendered via the native
     *  stroke path: filled directly with no band structure. Limited to 1-7 segments; `curves` and
     *  band data are ignored when present. Consecutive segments must share endpoints
     *  (`run[i].p2 == run[i+1].p0`) and the run must close (`run[n-1].p2 == run[0].p0`). */
    readonly strokeRun?: readonly QuadCurve[];
    /** @internal Lazily-computed band partitioning (memoized by `buildGlyphBands`). */
    _bands?: GlyphBands;
};

// ─── Slug glyph-data flag bits (packed into slugAtlas.w alongside bandMaxY) ────
// These mirror Eric Lengyel's reference shader's `glyphData.w` bit layout so the WGSL
// fragment shader can select feature paths at runtime. bits 0-7 hold bandMaxY.

/** @internal Outline is made of straight line segments, not quadratic Béziers (bit 8). */
export const GLYPH_FLAG_LINEAR = 0x0100;
/** @internal Even-odd fill rule instead of non-zero winding (bit 12). */
export const GLYPH_FLAG_EVENODD = 0x1000;
/** @internal Stroke segment count occupies bits 9-11 (0 ⇒ not a stroke glyph). */
export const GLYPH_STROKE_COUNT_SHIFT = 9;
/** @internal Gradient type occupies bits 13-15 (0 ⇒ no gradient, 1 ⇒ linear, 2 ⇒ radial). */
export const GLYPH_GRADIENT_TYPE_SHIFT = 13;
/** @internal Glyph is a stack of colour layers (bit 16); glyphLoc points to a colour header. */
export const GLYPH_FLAG_MULTICOLOR = 0x10000;

// ─── Public types ─────────────────────────────────────────────────────────

/** Identifier for a curve set (a font's glyph-curves map). Strings let callers use a
 *  human-readable key (e.g. the font face name) for easy debugging. */
export type CurveSetId = string;

/** Opaque bundle of glyph outlines (organized by curve-set) and the GPU atlases packed
 *  from them. Holds an arbitrary number of curve-sets — each curve-set gets its own atlas.
 *  Shared by reference across any number of `TextData`s that need the same glyph catalog. */
export interface GlyphStorage {
    readonly [glyphStorageBrand]: true;
    /** @internal Per-curve-set glyph outlines + the SharedAtlas they're packed into. */
    _curveSets: Map<CurveSetId, GlyphStorageCurveSet>;
}

// ─── Internal supporting types ────────────────────────────────────────────
// Tagged `@internal` on the type itself so the d.ts trim pass strips them from the
// published types. Fields therefore don't need `_` prefixes.

/** @internal Width of the curve / band textures (texels). */
export const TEX_WIDTH = 4096;

/** @internal Per-curve-set entry within a GlyphStorage. */
export type GlyphStorageCurveSet = {
    curves: Map<number, GlyphCurves>;
    atlas: SharedAtlas;
};

/** @internal Atlas slot for a single glyph inside a SharedAtlas. */
export type AtlasSlot = {
    /** Index of the first curve texel for this glyph. */
    curveTexelStart: number;
    /** Texel coordinates of the band header block for this glyph. */
    glyphLocX: number;
    glyphLocY: number;
    /** vBandCount - 1, hBandCount - 1 (matching the fragment shader expectations). */
    bandMaxX: number;
    bandMaxY: number;
    /** Number of bands per axis used when packing (≤ 8). */
    vBandCount: number;
    hBandCount: number;
    /** Slug glyph-data feature flags (bits 8-15) OR-ed into slugAtlas.w alongside bandMaxY.
     *  See `GLYPH_FLAG_*` / `GLYPH_*_SHIFT`. 0 for a plain non-zero-winding fill glyph. */
    flags: number;
};

/** @internal CPU + (lazy) GPU staging packed from a `GlyphStorage`'s glyph outlines.
 *  One `SharedAtlas` per curve-set; lifetime is bound to the storage. */
export type SharedAtlas = {
    /** Pooled curve texel staging (rgba32float, width 4096). */
    curveTexData: Float32Array;
    /** Number of curve texels actually used. */
    curveTexelsUsed: number;
    /** Pooled band texel staging (rgba32float, width 4096). */
    bandTexData: Float32Array;
    /** Number of band texels actually used. */
    bandTexelsUsed: number;
    /** Per-glyph atlas slot lookup. Slots are append-only and never moved. */
    glyphSlots: Map<number, AtlasSlot>;
    /** Monotonic version bumped whenever a new glyph is appended. */
    version: number;
    /** Lazy GPU resources (one set per SharedAtlas; recreated only on capacity grow). */
    gpu: SharedAtlasGpu | null;
};

/** @internal GPU-side companion to a `SharedAtlas`; populated lazily by
 *  `ensureSharedAtlasGpu` in `_gpu/text-textures.ts`. */
export type SharedAtlasGpu = {
    device: GPUDevice;
    curveTex: GPUTexture;
    bandTex: GPUTexture;
    curveTexRows: number;
    bandTexRows: number;
    uploadedVersion: number;
};

/** @internal Spatial-band partitioning for a glyph's curves. Memoized per `GlyphCurves`
 *  via `GlyphCurves._bands`. */
export type GlyphBands = {
    hBands: BandEntry[];
    vBands: BandEntry[];
    hBandCount: number;
    vBandCount: number;
};

/** @internal */
export type BandEntry = { curveIndices: number[] };

// ─── Public API ───────────────────────────────────────────────────────────

/** Build a `GlyphStorage`. If `initial` is provided, each curve-set is packed into its
 *  own atlas synchronously. The passed inner maps are *adopted* by the storage — the
 *  caller must not mutate them directly afterward (use `updateGlyphStorage` instead). */
export function createGlyphStorage(initial?: Map<CurveSetId, Map<number, GlyphCurves>>): GlyphStorage {
    const _curveSets = new Map<CurveSetId, GlyphStorageCurveSet>();
    if (initial) {
        for (const [curveSetId, curves] of initial) {
            _curveSets.set(curveSetId, makeCurveSet(curves));
        }
    }
    return { _curveSets } as unknown as GlyphStorage;
}

/** Add glyphs to the named curve-set, creating it if it doesn't exist yet. Glyph ids
 *  already present in the curve-set are skipped (the existing outline + atlas slot wins).
 *  Safe to call between frames: the atlas grows in place and the next render uploads the
 *  new glyphs. */
export function updateGlyphStorage(storage: GlyphStorage, curveSetId: CurveSetId, curves: ReadonlyMap<number, GlyphCurves>): void {
    let cs = storage._curveSets.get(curveSetId);
    if (!cs) {
        cs = makeCurveSet(new Map());
        storage._curveSets.set(curveSetId, cs);
    }
    for (const [glyphId, glyph] of curves) {
        if (cs.curves.has(glyphId)) {
            continue;
        }
        cs.curves.set(glyphId, glyph);
        cs.atlas.glyphSlots.set(glyphId, packAppendGlyph(cs.atlas, glyph));
    }
}

/** Release every GPU atlas owned by `storage`. Idempotent. The caller is responsible for
 *  ensuring no `TextData` is still drawing from this storage. */
export function disposeGlyphStorage(storage: GlyphStorage): void {
    for (const cs of storage._curveSets.values()) {
        const gpu = cs.atlas.gpu;
        if (gpu) {
            gpu.curveTex.destroy();
            gpu.bandTex.destroy();
            cs.atlas.gpu = null;
        }
    }
    storage._curveSets.clear();
}

// ─── Internal: SharedAtlas construction + glyph packing ───────────────────

const ROW_FLOATS = TEX_WIDTH * 4;

/** @internal Create an empty `SharedAtlas`. */
export function createSharedAtlas(): SharedAtlas {
    return {
        curveTexData: new Float32Array(ROW_FLOATS),
        curveTexelsUsed: 0,
        bandTexData: new Float32Array(ROW_FLOATS),
        bandTexelsUsed: 0,
        glyphSlots: new Map(),
        version: 0,
        gpu: null,
    };
}

function makeCurveSet(curves: Map<number, GlyphCurves>): GlyphStorageCurveSet {
    const atlas = createSharedAtlas();
    for (const [glyphId, glyph] of curves) {
        atlas.glyphSlots.set(glyphId, packAppendGlyph(atlas, glyph));
    }
    return { curves, atlas };
}

function ensureCurveCapacity(atlas: SharedAtlas, neededTexels: number): void {
    const neededFloats = neededTexels * 4;
    if (atlas.curveTexData.length >= neededFloats) {
        return;
    }
    let newFloats = Math.max(atlas.curveTexData.length * 2, ROW_FLOATS);
    while (newFloats < neededFloats) {
        newFloats *= 2;
    }
    // Round up to a whole row to keep texel math aligned.
    newFloats = Math.ceil(newFloats / ROW_FLOATS) * ROW_FLOATS;
    const grown = new Float32Array(newFloats);
    grown.set(atlas.curveTexData);
    atlas.curveTexData = grown;
}

function ensureBandCapacity(atlas: SharedAtlas, neededTexels: number): void {
    const neededFloats = neededTexels * 4;
    if (atlas.bandTexData.length >= neededFloats) {
        return;
    }
    let newFloats = Math.max(atlas.bandTexData.length * 2, ROW_FLOATS);
    while (newFloats < neededFloats) {
        newFloats *= 2;
    }
    newFloats = Math.ceil(newFloats / ROW_FLOATS) * ROW_FLOATS;
    const grown = new Float32Array(newFloats);
    grown.set(atlas.bandTexData);
    atlas.bandTexData = grown;
}

/** @internal Append `glyph` to `atlas`. Returns the new slot. Caller must guarantee
 *  glyph is not already present. */
export function packAppendGlyph(atlas: SharedAtlas, glyph: GlyphCurves): AtlasSlot {
    if (glyph.strokeRun && glyph.strokeRun.length > 0) {
        return packAppendStrokeGlyph(atlas, glyph.strokeRun);
    }
    if (glyph.layers && glyph.layers.length > 0) {
        return packAppendMulticolorGlyph(atlas, glyph);
    }
    const bands = buildGlyphBands(glyph);
    const curves = glyph.curves;
    // Line glyphs pack ONE texel per curve (both endpoints in a single texel); quadratic
    // glyphs pack TWO (p0,p1 then p2). A curve's texels must not straddle a row boundary.
    const isLinear = glyph.linear === true;
    const texelsPerCurve = isLinear ? 1 : 2;

    // ── Curve texels. ──
    let curveTexel = atlas.curveTexelsUsed;
    const startTexel = curveTexel;
    const curveTexelPositions: number[] = new Array(curves.length);
    for (let i = 0; i < curves.length; i++) {
        const rowStart = (curveTexel / TEX_WIDTH) | 0;
        const rowLast = ((curveTexel + texelsPerCurve - 1) / TEX_WIDTH) | 0;
        if (rowStart !== rowLast) {
            curveTexel = (rowStart + 1) * TEX_WIDTH;
        }
        curveTexelPositions[i] = curveTexel;
        curveTexel += texelsPerCurve;
    }
    const curveTexelsEnd = curveTexel;
    ensureCurveCapacity(atlas, curveTexelsEnd);

    const curveData = atlas.curveTexData;
    for (let i = 0; i < curves.length; i++) {
        const c = curves[i]!;
        const tl = curveTexelPositions[i]!;
        const o0 = tl * 4;
        if (isLinear) {
            // Straight segment: endpoints p0 → p2 (the control point p1 is ignored).
            curveData[o0] = c.p0x;
            curveData[o0 + 1] = c.p0y;
            curveData[o0 + 2] = c.p2x;
            curveData[o0 + 3] = c.p2y;
        } else {
            curveData[o0] = c.p0x;
            curveData[o0 + 1] = c.p0y;
            curveData[o0 + 2] = c.p1x;
            curveData[o0 + 3] = c.p1y;
            const o1 = (tl + 1) * 4;
            curveData[o1] = c.p2x;
            curveData[o1 + 1] = c.p2y;
            // (.zw left zero; padded.)
        }
    }
    atlas.curveTexelsUsed = curveTexelsEnd;

    // ── Optional gradient: 3 contiguous curve texels (geom, color0, color1). ──
    let gradType = 0;
    let gradLocX = 0;
    let gradLocY = 0;
    if (glyph.gradient) {
        const g = glyph.gradient;
        // geom encodes the ramp so the shader computes t in [0,1]:
        //   linear: t = geom.x*x + geom.y*y + geom.z        (projection onto the p0→p1 axis)
        //   radial: t = length(x*geom.z - geom.x, y*geom.z - geom.y)  (= |pos-center|/radius)
        let geomX: number;
        let geomY: number;
        let geomZ: number;
        if (g.type === "linear") {
            gradType = 1;
            const dx = g.p1[0] - g.p0[0];
            const dy = g.p1[1] - g.p0[1];
            const len2 = dx * dx + dy * dy || 1;
            geomX = dx / len2;
            geomY = dy / len2;
            geomZ = -(g.p0[0] * dx + g.p0[1] * dy) / len2;
        } else {
            gradType = 2;
            const invR = g.radius !== 0 ? 1 / g.radius : 0;
            geomZ = invR;
            geomX = g.center[0] * invR;
            geomY = g.center[1] * invR;
        }
        let gradTexel = atlas.curveTexelsUsed;
        const rowStart = (gradTexel / TEX_WIDTH) | 0;
        const rowLast = ((gradTexel + 2) / TEX_WIDTH) | 0;
        if (rowStart !== rowLast) {
            gradTexel = (rowStart + 1) * TEX_WIDTH;
        }
        ensureCurveCapacity(atlas, gradTexel + 3);
        const cd = atlas.curveTexData;
        const go = gradTexel * 4;
        cd[go] = geomX;
        cd[go + 1] = geomY;
        cd[go + 2] = geomZ;
        const c0 = (gradTexel + 1) * 4;
        cd[c0] = g.color0[0];
        cd[c0 + 1] = g.color0[1];
        cd[c0 + 2] = g.color0[2];
        cd[c0 + 3] = g.color0[3];
        const c1 = (gradTexel + 2) * 4;
        cd[c1] = g.color1[0];
        cd[c1 + 1] = g.color1[1];
        cd[c1 + 2] = g.color1[2];
        cd[c1 + 3] = g.color1[3];
        gradLocX = gradTexel % TEX_WIDTH;
        gradLocY = (gradTexel / TEX_WIDTH) | 0;
        atlas.curveTexelsUsed = gradTexel + 3;
    }
    // ── Band block: an optional leading gradient-pointer texel, then headers (which must not
    // straddle a row), then the curve-index lists. The gradient pointer lives at glyphLoc.x-1
    // (same row) so the shader can find the gradient data from glyphData.xy. ──
    const pointerTexels = gradType !== 0 ? 1 : 0;
    const headerCount = bands.hBandCount + bands.vBandCount;
    let bandStart = atlas.bandTexelsUsed;
    const curX = bandStart % TEX_WIDTH;
    if (curX + pointerTexels + headerCount > TEX_WIDTH) {
        bandStart = (((bandStart / TEX_WIDTH) | 0) + 1) * TEX_WIDTH;
    }
    const blockStart = bandStart + pointerTexels;
    const glyphLocX = blockStart % TEX_WIDTH;
    const glyphLocY = (blockStart / TEX_WIDTH) | 0;

    const allBands = [...bands.hBands, ...bands.vBands];
    let curveListOffset = headerCount;
    const bandOffsets: number[] = new Array(allBands.length);
    for (let i = 0; i < allBands.length; i++) {
        bandOffsets[i] = curveListOffset;
        curveListOffset += allBands[i]!.curveIndices.length;
    }
    const bandTexelsEnd = blockStart + curveListOffset;
    ensureBandCapacity(atlas, bandTexelsEnd);

    const bandData = atlas.bandTexData;
    // Gradient pointer (at glyphLoc.x - 1), if any.
    if (pointerTexels !== 0) {
        const pd = bandStart * 4;
        bandData[pd] = gradLocX;
        bandData[pd + 1] = gradLocY;
    }
    // Headers.
    for (let i = 0; i < allBands.length; i++) {
        const tl = blockStart + i;
        const di = tl * 4;
        bandData[di] = allBands[i]!.curveIndices.length;
        bandData[di + 1] = bandOffsets[i]!;
    }
    // Curve refs.
    for (let i = 0; i < allBands.length; i++) {
        const band = allBands[i]!;
        const listStart = blockStart + bandOffsets[i]!;
        for (let j = 0; j < band.curveIndices.length; j++) {
            const ci = band.curveIndices[j]!;
            const curveTexelAbs = curveTexelPositions[ci]!;
            void startTexel; // (kept to make the curve-start anchor obvious for future code).
            const cTexX = curveTexelAbs % TEX_WIDTH;
            const cTexY = (curveTexelAbs / TEX_WIDTH) | 0;
            const tl = listStart + j;
            const di = tl * 4;
            bandData[di] = cTexX;
            bandData[di + 1] = cTexY;
        }
    }
    atlas.bandTexelsUsed = bandTexelsEnd;

    atlas.version++;

    let flags = 0;
    if (glyph.fillRule === "evenodd") {
        flags |= GLYPH_FLAG_EVENODD;
    }
    if (isLinear) {
        flags |= GLYPH_FLAG_LINEAR;
    }
    if (gradType !== 0) {
        flags |= gradType << GLYPH_GRADIENT_TYPE_SHIFT;
    }

    return {
        curveTexelStart: startTexel,
        glyphLocX,
        glyphLocY,
        bandMaxX: bands.vBandCount - 1,
        bandMaxY: bands.hBandCount - 1,
        vBandCount: bands.vBandCount,
        hBandCount: bands.hBandCount,
        flags,
    };
}

// ─── Internal: MULTICOLOR layer packing ───────────────────────────────────

/** @internal Pack one quadratic outline (curve texels + band block, no gradient/flags) into the
 *  atlas and return its band-block location. Used per MULTICOLOR layer. */
function packOutlineBlock(atlas: SharedAtlas, curves: readonly QuadCurve[], bands: GlyphBands): { glyphLocX: number; glyphLocY: number } {
    // Curve texels: two per quadratic curve, not straddling a row.
    let curveTexel = atlas.curveTexelsUsed;
    const positions: number[] = new Array(curves.length);
    for (let i = 0; i < curves.length; i++) {
        const rowStart = (curveTexel / TEX_WIDTH) | 0;
        const rowLast = ((curveTexel + 1) / TEX_WIDTH) | 0;
        if (rowStart !== rowLast) {
            curveTexel = (rowStart + 1) * TEX_WIDTH;
        }
        positions[i] = curveTexel;
        curveTexel += 2;
    }
    ensureCurveCapacity(atlas, curveTexel);
    const cd = atlas.curveTexData;
    for (let i = 0; i < curves.length; i++) {
        const c = curves[i]!;
        const o0 = positions[i]! * 4;
        cd[o0] = c.p0x;
        cd[o0 + 1] = c.p0y;
        cd[o0 + 2] = c.p1x;
        cd[o0 + 3] = c.p1y;
        const o1 = (positions[i]! + 1) * 4;
        cd[o1] = c.p2x;
        cd[o1 + 1] = c.p2y;
    }
    atlas.curveTexelsUsed = curveTexel;

    // Band block: headers must not straddle a row; followed by curve-index lists.
    const headerCount = bands.hBandCount + bands.vBandCount;
    let bandStart = atlas.bandTexelsUsed;
    if (bandStart % TEX_WIDTH + headerCount > TEX_WIDTH) {
        bandStart = (((bandStart / TEX_WIDTH) | 0) + 1) * TEX_WIDTH;
    }
    const glyphLocX = bandStart % TEX_WIDTH;
    const glyphLocY = (bandStart / TEX_WIDTH) | 0;
    const allBands = [...bands.hBands, ...bands.vBands];
    let curveListOffset = headerCount;
    const bandOffsets: number[] = new Array(allBands.length);
    for (let i = 0; i < allBands.length; i++) {
        bandOffsets[i] = curveListOffset;
        curveListOffset += allBands[i]!.curveIndices.length;
    }
    ensureBandCapacity(atlas, bandStart + curveListOffset);
    const bd = atlas.bandTexData;
    for (let i = 0; i < allBands.length; i++) {
        const di = (bandStart + i) * 4;
        bd[di] = allBands[i]!.curveIndices.length;
        bd[di + 1] = bandOffsets[i]!;
    }
    for (let i = 0; i < allBands.length; i++) {
        const band = allBands[i]!;
        const listStart = bandStart + bandOffsets[i]!;
        for (let j = 0; j < band.curveIndices.length; j++) {
            const abs = positions[band.curveIndices[j]!]!;
            const di = (listStart + j) * 4;
            bd[di] = abs % TEX_WIDTH;
            bd[di + 1] = (abs / TEX_WIDTH) | 0;
        }
    }
    atlas.bandTexelsUsed = bandStart + curveListOffset;
    return { glyphLocX, glyphLocY };
}

/** @internal Pack a COLR-style layered glyph: each layer is an independent outline packed on a
 *  shared band grid (same bounds + numBands), then a colour header lists (layerGlyphLoc, colour)
 *  pairs. `glyphLoc` points at the header; the shader loops it compositing bottom → top. */
function packAppendMulticolorGlyph(atlas: SharedAtlas, glyph: GlyphCurves): AtlasSlot {
    const layers = glyph.layers!;
    let maxCurves = 1;
    for (const l of layers) {
        maxCurves = Math.max(maxCurves, l.curves.length);
    }
    const numBands = Math.max(1, Math.min(8, Math.floor(maxCurves / 2)));

    const locs: { glyphLocX: number; glyphLocY: number }[] = [];
    for (const l of layers) {
        const bands = buildBandsWith(l.curves, glyph.bounds, numBands);
        locs.push(packOutlineBlock(atlas, l.curves, bands));
    }

    // Colour header: [layerCount], then per layer two texels — [glyphLoc.xy] and the packed
    // colour ([.x = r + g·256, .y = b], bytes 0-255). Kept within one row for simple addressing.
    const headerTexels = 1 + layers.length * 2;
    let headerStart = atlas.bandTexelsUsed;
    if (headerStart % TEX_WIDTH + headerTexels > TEX_WIDTH) {
        headerStart = (((headerStart / TEX_WIDTH) | 0) + 1) * TEX_WIDTH;
    }
    ensureBandCapacity(atlas, headerStart + headerTexels);
    const bd = atlas.bandTexData;
    bd[headerStart * 4] = layers.length;
    for (let i = 0; i < layers.length; i++) {
        const loc = locs[i]!;
        const c = layers[i]!.color;
        const pLoc = (headerStart + 1 + i * 2) * 4;
        bd[pLoc] = loc.glyphLocX;
        bd[pLoc + 1] = loc.glyphLocY;
        const pCol = (headerStart + 2 + i * 2) * 4;
        const r = Math.round(clamp01(c[0]) * 255);
        const g = Math.round(clamp01(c[1]) * 255);
        const b = Math.round(clamp01(c[2]) * 255);
        bd[pCol] = r + g * 256;
        bd[pCol + 1] = b;
    }
    atlas.bandTexelsUsed = headerStart + headerTexels;

    return {
        curveTexelStart: 0,
        glyphLocX: headerStart % TEX_WIDTH,
        glyphLocY: (headerStart / TEX_WIDTH) | 0,
        bandMaxX: numBands - 1,
        bandMaxY: numBands - 1,
        vBandCount: numBands,
        hBandCount: numBands,
        flags: GLYPH_FLAG_MULTICOLOR,
    };
}

function clamp01(x: number): number {
    return x < 0 ? 0 : x > 1 ? 1 : x;
}

/** @internal Pack a native STROKE glyph: a closed contiguous quadratic run stored two points per
 *  texel (on-curve in .xy, off-curve control in .zw) across `n+1` consecutive texels on one row.
 *  glyphLoc points at the run start in the CURVE texture; the segment count goes in bits 9-11. */
function packAppendStrokeGlyph(atlas: SharedAtlas, run: readonly QuadCurve[]): AtlasSlot {
    const n = Math.min(7, run.length);
    const texelCount = n + 1;
    // Keep the whole run on one row (the shader walks consecutive columns).
    let start = atlas.curveTexelsUsed;
    if (start % TEX_WIDTH + texelCount > TEX_WIDTH) {
        start = (((start / TEX_WIDTH) | 0) + 1) * TEX_WIDTH;
    }
    ensureCurveCapacity(atlas, start + texelCount);
    const cd = atlas.curveTexData;
    for (let i = 0; i < n; i++) {
        const c = run[i]!;
        const o = (start + i) * 4;
        cd[o] = c.p0x;
        cd[o + 1] = c.p0y;
        cd[o + 2] = c.p1x;
        cd[o + 3] = c.p1y;
    }
    // Final texel: the last segment's end point (closes the chain).
    const last = run[n - 1]!;
    const of = (start + n) * 4;
    cd[of] = last.p2x;
    cd[of + 1] = last.p2y;
    atlas.curveTexelsUsed = start + texelCount;

    return {
        curveTexelStart: start,
        glyphLocX: start % TEX_WIDTH,
        glyphLocY: (start / TEX_WIDTH) | 0,
        bandMaxX: 0,
        bandMaxY: 0,
        vBandCount: 1,
        hBandCount: 1,
        flags: n << GLYPH_STROKE_COUNT_SHIFT,
    };
}

// ─── Internal: spatial-band partitioning ──────────────────────────────────

function curveAt(curves: readonly QuadCurve[], i: number): QuadCurve {
    const c = curves[i];
    if (!c) {
        throw new Error("buildGlyphBands: invalid curve index");
    }
    return c;
}

function buildBandsInternal(g: GlyphCurves): GlyphBands {
    const numBands = Math.max(1, Math.min(8, Math.floor(g.curves.length / 2)));
    return buildBandsWith(g.curves, g.bounds, numBands);
}

/** @internal Partition `curves` into `numBands`×`numBands` h/v bands over `bounds`. Exposed so
 *  MULTICOLOR layers can share one band grid (identical bounds + numBands) with the shader. */
export function buildBandsWith(curves: readonly QuadCurve[], bounds: GlyphBounds, numBands: number): GlyphBands {
    const { xMin, yMin, xMax, yMax } = bounds;
    const width = xMax - xMin;
    const height = yMax - yMin;
    const bandH = height / numBands;
    const bandW = width / numBands;

    const hBands: BandEntry[] = [];
    const vBands: BandEntry[] = [];
    for (let i = 0; i < numBands; i++) {
        hBands.push({ curveIndices: [] });
        vBands.push({ curveIndices: [] });
    }

    for (let ci = 0; ci < curves.length; ci++) {
        const c = curveAt(curves, ci);
        const cyMin = Math.min(c.p0y, c.p1y, c.p2y);
        const cyMax = Math.max(c.p0y, c.p1y, c.p2y);
        const cxMin = Math.min(c.p0x, c.p1x, c.p2x);
        const cxMax = Math.max(c.p0x, c.p1x, c.p2x);
        if (height > 0) {
            for (let b = 0; b < numBands; b++) {
                const bMinY = yMin + b * bandH;
                const bMaxY = yMin + (b + 1) * bandH;
                if (cyMax >= bMinY && cyMin <= bMaxY) {
                    hBands[b]!.curveIndices.push(ci);
                }
            }
        }
        if (width > 0) {
            for (let b = 0; b < numBands; b++) {
                const bMinX = xMin + b * bandW;
                const bMaxX = xMin + (b + 1) * bandW;
                if (cxMax >= bMinX && cxMin <= bMaxX) {
                    vBands[b]!.curveIndices.push(ci);
                }
            }
        }
    }

    // Sort curves: h-bands by descending max x, v-bands by descending max y (early-exit in shader).
    for (const band of hBands) {
        band.curveIndices.sort((a, b) => {
            const ca = curveAt(curves, a);
            const cb = curveAt(curves, b);
            return Math.max(cb.p0x, cb.p1x, cb.p2x) - Math.max(ca.p0x, ca.p1x, ca.p2x);
        });
    }
    for (const band of vBands) {
        band.curveIndices.sort((a, b) => {
            const ca = curveAt(curves, a);
            const cb = curveAt(curves, b);
            return Math.max(cb.p0y, cb.p1y, cb.p2y) - Math.max(ca.p0y, ca.p1y, ca.p2y);
        });
    }

    return { hBands, vBands, hBandCount: numBands, vBandCount: numBands };
}

/** @internal Get (and memoize) the band partitioning for a glyph's curves. */
export function buildGlyphBands(g: GlyphCurves): GlyphBands {
    return (g._bands ??= buildBandsInternal(g));
}
