/** COLR/CPAL color-glyph expansion: turns a single color glyph id into its ordered list of
 *  outline layers (bottom-to-top), each tagged with its CPAL palette color.
 *
 *  This is the bridge between text-shaper's color tables and the Slug outline pipeline: every
 *  layer is itself a plain outline glyph in the same font, so the renderer draws an emoji as a
 *  stack of normally-extracted glyphs, each filled with a flat palette color. Only COLR v0
 *  (layered solid fills) is handled — the format Twemoji-style emoji fonts use. v1 paint graphs
 *  (gradients, transforms) fall through as "no color layers". */

import { getColorLayers, getColor } from "text-shaper";
import type { Font } from "./font.js";

/** One COLR layer: an outline glyph id plus the flat color it is filled with. */
export interface ColorGlyphLayer {
    /** Outline glyph id (in the same font) to extract + render for this layer. */
    readonly glyphId: number;
    /** Layer fill color as RGBA in [0,1]. Sourced from the CPAL palette (sRGB bytes / 255). */
    readonly color: readonly [number, number, number, number];
}

/** Expand a COLR v0 color glyph into its ordered (bottom-to-top) layers. Returns `null` when the
 *  font has no color tables, the glyph has no color record, or no usable palette is present —
 *  callers then render the glyph as a normal monochrome outline. `paletteIndex` selects the CPAL
 *  palette (0 = default). */
export function expandColorGlyph(font: Font, glyphId: number, paletteIndex = 0): ColorGlyphLayer[] | null {
    const raw = font._font;
    const colr = raw.colr;
    const cpal = raw.cpal;
    if (!colr || !cpal) {
        return null;
    }
    const layers = getColorLayers(colr, glyphId);
    if (!layers || layers.length === 0) {
        return null;
    }
    const out: ColorGlyphLayer[] = [];
    for (const layer of layers) {
        const c = getColor(cpal, paletteIndex, layer.paletteIndex);
        // 0xFFFF is the CPAL "use foreground/text color" sentinel; treat as opaque white so the
        // run/whole-block color shows through unchanged.
        const color: readonly [number, number, number, number] = c
            ? [c.red / 255, c.green / 255, c.blue / 255, c.alpha / 255]
            : [1, 1, 1, 1];
        out.push({ glyphId: layer.glyphId, color });
    }
    return out;
}
