/** Default convenience TextData: shapes text (with optional emoji fallback) + extracts curves
 *  into a fresh GlyphStorage. When an emoji (color) fallback font is supplied, color glyphs are
 *  expanded into COLR layers and laid out as a second run/curve-set, so emoji render in color. */

import type { Font } from "./font.js";
import { extractGlyphCurves } from "./glyph-extraction.js";
import type { CurveSetId, GlyphCurves, GlyphStorage } from "./glyph-storage.js";
import { createGlyphStorage, disposeGlyphStorage, updateGlyphStorage } from "./glyph-storage.js";
import type { GlyphRun, TextData } from "./text-data.js";
import { createTextData, disposeTextData, updateTextData } from "./text-data.js";
import type { LaidText, TextLayoutOptions } from "./layout.js";
import { layoutText } from "./layout.js";
import { getFontFamily } from "text-shaper";

declare const defaultTextDataBrand: unique symbol;

/** Convenience text-data variant that owns its `GlyphStorage` and exposes the laid-out
 *  pixel-space `width` / `height` of the text block. Produced by `createDefaultTextData`. */
export interface DefaultTextData extends TextData {
    readonly [defaultTextDataBrand]: true;
    /** Pixel-space width of the laid-out run (max line width). */
    readonly width: number;
    /** Pixel-space height of the laid-out run (lines × line-height). */
    readonly height: number;
    /** @internal Primary font used to shape this data. */
    readonly _font: Font;
    /** @internal Font stack: `[primary, ...fallbacks]`. The same order is used by layout. */
    readonly _fonts: Font[];
    /** @internal Font size in pixels used to shape this data. */
    readonly _fontSizePx: number;
    /** @internal Layout options captured at create-time. */
    readonly _options: TextLayoutOptions | undefined;
    /** @internal Curve-set id per font index (parallel to `_fonts`). */
    readonly _curveSetIds: CurveSetId[];
    /** @internal GlyphStorage owned by this DefaultTextData. Disposed by `disposeDefaultTextData`. */
    readonly _storage: GlyphStorage;
}

/** Derive the curve-set id from the font's family name (e.g. "Inter", "Roboto"). Falls back
 *  to `"font"` for fonts that lack a usable name table. */
function familyCurveSetId(font: Font): CurveSetId {
    return (font._font.name && getFontFamily(font._font.name)) || "font";
}

/** Build glyph runs from a laid-out block: extract each run's outline ids from its font into a
 *  per-curve-set inner map, and assemble the `GlyphRun` list. The primary run (font index 0) is
 *  always emitted first so callers can treat `data.runs[0]` as the text run. */
function buildRuns(
    fonts: Font[],
    curveSetIds: CurveSetId[],
    laid: LaidText,
    textColor: readonly [number, number, number, number] | undefined
): { runs: GlyphRun[]; curveSetMap: Map<CurveSetId, Map<number, GlyphCurves>> } {
    const curveSetMap = new Map<CurveSetId, Map<number, GlyphCurves>>();
    const runs: GlyphRun[] = [];
    for (const laidRun of laid.runs) {
        const font = fonts[laidRun.fontIndex]!;
        const curveSetId = curveSetIds[laidRun.fontIndex]!;
        let inner = curveSetMap.get(curveSetId);
        if (!inner) {
            inner = new Map<number, GlyphCurves>();
            curveSetMap.set(curveSetId, inner);
        }
        extractGlyphCurves(font, laidRun.glyphIds, inner);
        runs.push({
            curveSet: curveSetId,
            glyphs: laidRun.glyphs,
            pixelsPerFontUnit: laidRun.pixelsPerFontUnit,
            // Color (emoji) runs carry per-glyph palette colors; only the primary text run uses
            // the caller's text color as its default.
            defaultColor: laidRun.isColor ? undefined : textColor,
        });
    }
    return { runs, curveSetMap };
}

/** Shape `text` with the default layout, extract glyph curves, and bundle into a
 *  `DefaultTextData`. `textColor` is applied as the (primary) run's defaultColor (per-glyph color
 *  overrides remain available via direct `updateTextData(replaceRun)` calls).
 *
 *  Pass `emojiFont` (a COLR/CPAL color font, e.g. Twemoji) to render emoji in color: any glyph the
 *  primary font lacks — or that requests emoji presentation (VS16) — is shaped from the emoji font
 *  and its color layers laid out as an additional run.
 *
 *  The returned `DefaultTextData` owns its underlying `GlyphStorage` — release both with
 *  `disposeDefaultTextData(data)`. */
export function createDefaultTextData(
    font: Font,
    fontSizePx: number,
    text: string,
    textColor?: readonly [number, number, number, number],
    options?: TextLayoutOptions,
    emojiFont?: Font
): DefaultTextData {
    const fonts = emojiFont ? [font, emojiFont] : [font];
    const curveSetIds = fonts.map(familyCurveSetId);
    const laid = layoutText(fonts, text, fontSizePx, options);
    const { runs, curveSetMap } = buildRuns(fonts, curveSetIds, laid, textColor);
    const storage = createGlyphStorage(curveSetMap);
    return Object.assign(createTextData(storage, runs), {
        width: laid.width,
        height: laid.height,
        _font: font,
        _fonts: fonts,
        _fontSizePx: fontSizePx,
        _options: options,
        _curveSetIds: curveSetIds,
        _storage: storage,
    }) as DefaultTextData;
}

/** Re-shape `text` and rebuild the run list. New glyphs are added to the storage in place. When
 *  `textColor` is omitted, the live primary run's existing `defaultColor` is preserved (so any
 *  caller-driven color override survives a text re-shape). */
export function updateDefaultTextData(data: DefaultTextData, text: string, textColor?: readonly [number, number, number, number]): void {
    const laid = layoutText(data._fonts, text, data._fontSizePx, data._options);

    // Preserve the primary run's current default color when the caller doesn't override it. The
    // primary run is the one drawing from the primary font's curve set.
    const primaryCurveSetId = data._curveSetIds[0]!;
    const prevPrimaryRun = data.runs.find((r) => r.curveSet === primaryCurveSetId);
    const resolvedColor = textColor ?? prevPrimaryRun?.defaultColor;

    const { runs, curveSetMap } = buildRuns(data._fonts, data._curveSetIds, laid, resolvedColor);
    // Add any newly-seen outlines to each curve set in place (existing ids are a no-op).
    for (const [curveSetId, inner] of curveSetMap) {
        updateGlyphStorage(data._storage, curveSetId, inner);
    }
    updateTextData(data, { update: "reset", runs, storage: data._storage });
    // Refresh the cached width/height on the branded object.
    Object.assign(data, { width: laid.width, height: laid.height });
}

/** Release the per-block GPU resources AND the underlying `GlyphStorage` owned by `data`. */
export function disposeDefaultTextData(data: DefaultTextData): void {
    disposeTextData(data);
    disposeGlyphStorage(data._storage);
}
