/** Default LTR + word-wrap + align layout, backed by text-shaper, with multi-font fallback.
 *
 *  Public surface: `TextLayoutOptions` (the options bag, public) and `layoutText` (the
 *  internal implementation; not exported from `src/index.ts`). Callers driving their own
 *  layout don't import this module and pay zero bytes for it.
 *
 *  Fallback: callers pass an ordered font list `[primary, ...fallbacks]`. Each grapheme
 *  cluster is routed to the first font that should render it (emoji-presentation and
 *  primary-coverage rules below), and the laid-out glyphs are grouped into one `LaidRun`
 *  per font. Color (COLR) glyphs in a fallback font are expanded into per-layer glyphs with
 *  flat palette colors, so the Slug outline renderer draws emoji as stacked colored layers. */

import { UnicodeBuffer, shape, splitGraphemes } from "text-shaper";
import type { Font } from "./font.js";
import type { PlacedGlyph } from "./text-data.js";
import { expandColorGlyph } from "./color-glyph.js";

/** Options for the default text layout helper, expressed in output pixels with simple LTR word wrapping. */
export type TextLayoutOptions = {
    /** Max line width in pixels before word-wrap. Default: Infinity. */
    readonly maxWidth?: number;
    /** Line-height multiplier. Default: 1.2. */
    readonly lineHeight?: number;
    /** Horizontal alignment. Default: "left". */
    readonly align?: "left" | "center" | "right";
    /** Extra spacing in font units. Default: 0. */
    readonly letterSpacing?: number;
    /** Tab size in spaces. Default: 4. */
    readonly tabSize?: number;
};

/** @internal One laid-out run: all glyphs that belong to a single font, ready to be wrapped into a
 *  `GlyphRun` against that font's curve set. `glyphIds` is the set of outline ids the run touches
 *  (already COLR-expanded — i.e. layer ids for color glyphs), for the extraction step. */
export interface LaidRun {
    /** Index into the `fonts` array passed to `layoutText`. */
    readonly fontIndex: number;
    /** Font-units → pixels scale for this run's font. */
    readonly pixelsPerFontUnit: number;
    /** Placed glyphs (with per-glyph `color` set for COLR layers). */
    readonly glyphs: PlacedGlyph[];
    /** Outline ids referenced by `glyphs`, for curve extraction. */
    readonly glyphIds: Set<number>;
    /** True when this run carries COLR color layers (per-glyph colors already baked). */
    readonly isColor: boolean;
}

/** @internal Result of the default multi-font layout. */
export interface LaidText {
    /** One run per font actually used, primary first. */
    readonly runs: LaidRun[];
    /** Pixel-space width of the laid-out block (max line width). */
    readonly width: number;
    /** Pixel-space height of the laid-out block (lines × line-height). */
    readonly height: number;
}

const VS16 = 0xfe0f;
const VS15 = 0xfe0e;
const ZWJ = 0x200d;

/** Strip emoji variation selectors (VS15/VS16) from a string. text-shaper does not consume them
 *  into the emoji cluster, so left in place they shape to a stray full-advance .notdef-like glyph
 *  (e.g. Twemoji gid for U+FE0F). They only signal text/emoji presentation, carry no width, and are
 *  safe to drop once font routing has been decided. ZWJ is preserved so emoji ZWJ sequences ligate. */
function stripVariationSelectors(s: string): string {
    let out = "";
    for (const ch of s) {
        const cp = ch.codePointAt(0)!;
        if (cp !== VS16 && cp !== VS15) {
            out += ch;
        }
    }
    return out;
}

/** Pick which font in `fonts` should render a grapheme cluster. fonts[0] is the primary;
 *  fonts[1..] are fallbacks (emoji). A cluster goes to a fallback when it requests emoji
 *  presentation (VS16) or the primary lacks its base glyph, and the fallback covers it. */
function pickFont(fonts: Font[], cluster: string): number {
    const cps: number[] = [];
    for (const ch of cluster) {
        cps.push(ch.codePointAt(0)!);
    }
    let base = cps[0]!;
    for (const cp of cps) {
        if (cp !== VS16 && cp !== VS15 && cp !== ZWJ) {
            base = cp;
            break;
        }
    }
    const emojiPresentation = cps.includes(VS16);
    const textPresentation = cps.includes(VS15);
    const primaryHas = fonts[0]!._font.glyphId(base) !== 0;
    if (!textPresentation) {
        for (let fi = 1; fi < fonts.length; fi++) {
            const covered = fonts[fi]!._font.glyphId(base) !== 0;
            if (covered && (emojiPresentation || !primaryHas)) {
                return fi;
            }
        }
    }
    if (primaryHas) {
        return 0;
    }
    for (let fi = 1; fi < fonts.length; fi++) {
        if (fonts[fi]!._font.glyphId(base) !== 0) {
            return fi;
        }
    }
    return 0;
}

interface ShapedEntry {
    fontIndex: number;
    glyphId: number;
    /** Advance, x/y offset already converted to pixels using the entry's font scale. */
    xAdvancePx: number;
    xOffsetPx: number;
    yOffsetPx: number;
    isSpace: boolean;
}

interface LayoutGlyph {
    fontIndex: number;
    glyphId: number;
    /** Pixel x at line start (line-relative). */
    x: number;
    /** Line index — used to bake the Y after alignment. */
    line: number;
    xAdvancePx: number;
    xOffsetPx: number;
    yOffsetPx: number;
    isSpace: boolean;
}

/** Shape one same-font segment, appending pixel-space shaped entries to `out`. */
function shapeSegment(font: Font, fontIndex: number, text: string, scale: number, spaceGid: number, letterSpacingPx: number, out: ShapedEntry[]): void {
    const buf = new UnicodeBuffer();
    buf.addStr(text);
    const glyphBuffer = shape(font._font, buf);
    for (const { info, position } of glyphBuffer) {
        const glyphId = info.glyphId;
        out.push({
            fontIndex,
            glyphId,
            xAdvancePx: position.xAdvance * scale + letterSpacingPx,
            xOffsetPx: position.xOffset * scale,
            yOffsetPx: position.yOffset * scale,
            // Spaces only ever come from the primary font (the fallback fonts never claim a
            // space cluster), so identifying them by the primary space glyph is sufficient.
            isSpace: fontIndex === 0 && glyphId === spaceGid,
        });
    }
}

/** @internal Default LTR + word-wrap + align layout with multi-font fallback. `fonts[0]` is the
 *  primary; any extra fonts are fallbacks (typically a color emoji font). Returns one run per font
 *  used, plus the block's pixel-space size. */
export function layoutText(fonts: Font[], text: string, fontSizePx: number, options?: TextLayoutOptions): LaidText {
    const primary = fonts[0]!._font;
    const maxWidth = options?.maxWidth ?? Infinity;
    const lineHeightMult = options?.lineHeight ?? 1.2;
    const textAlign = options?.align ?? "left";
    const letterSpacing = options?.letterSpacing ?? 0;
    const tabSize = options?.tabSize ?? 4;

    const scales: number[] = fonts.map((f) => f._font.scaleForSize(fontSizePx));
    const primaryScale = scales[0]!;
    const lineHeightPx = fontSizePx * lineHeightMult;
    const spaceGid = primary.glyphId(32);

    const collapsed = text.replace(/\t/g, " ".repeat(tabSize)).replace(/ +/g, " ");
    const paragraphs = collapsed.split("\n");

    const lines: LayoutGlyph[][] = [];
    const lineWidths: number[] = [];

    for (const para of paragraphs) {
        const trimmed = para.trim();
        if (trimmed.length === 0) {
            lines.push([]);
            lineWidths.push(0);
            continue;
        }

        // ── Font-fallback segmentation: group consecutive grapheme clusters by chosen font,
        //    then shape each maximal same-font segment with its own font. ──
        const shaped: ShapedEntry[] = [];
        if (fonts.length === 1) {
            // Fast path (also keeps single-font output byte-identical to the pre-fallback layout).
            shapeSegment(fonts[0]!, 0, trimmed, primaryScale, spaceGid, letterSpacing * primaryScale, shaped);
        } else {
            const clusters = splitGraphemes(trimmed);
            let segFont = clusters.length > 0 ? pickFont(fonts, clusters[0]!) : 0;
            let segText = "";
            const flush = (): void => {
                if (segText.length === 0) {
                    return;
                }
                shapeSegment(fonts[segFont]!, segFont, segText, scales[segFont]!, spaceGid, letterSpacing * scales[segFont]!, shaped);
                segText = "";
            };
            for (let i = 0; i < clusters.length; i++) {
                const fi = pickFont(fonts, clusters[i]!);
                if (fi !== segFont && segText.length > 0) {
                    flush();
                }
                segFont = fi;
                segText += stripVariationSelectors(clusters[i]!);
            }
            flush();
        }

        let currentLine: LayoutGlyph[] = [];
        let lineCursorX = 0;
        let i = 0;
        while (i < shaped.length) {
            // Eat leading spaces (consume into current line — gets trimmed on wrap).
            while (i < shaped.length && shaped[i]!.isSpace) {
                const s = shaped[i]!;
                currentLine.push({
                    fontIndex: s.fontIndex,
                    glyphId: s.glyphId,
                    x: lineCursorX,
                    line: lines.length,
                    xAdvancePx: s.xAdvancePx,
                    xOffsetPx: s.xOffsetPx,
                    yOffsetPx: s.yOffsetPx,
                    isSpace: true,
                });
                lineCursorX += s.xAdvancePx;
                i++;
            }
            const wordGlyphs: ShapedEntry[] = [];
            let wordWidth = 0;
            while (i < shaped.length && !shaped[i]!.isSpace) {
                const s = shaped[i]!;
                wordGlyphs.push(s);
                wordWidth += s.xAdvancePx;
                i++;
            }
            if (lineCursorX + wordWidth > maxWidth && currentLine.length > 0) {
                while (currentLine.length > 0 && currentLine[currentLine.length - 1]!.isSpace) {
                    currentLine.pop();
                }
                const last = currentLine[currentLine.length - 1];
                const lw = last ? last.x + last.xAdvancePx : 0;
                lines.push(currentLine);
                lineWidths.push(lw);
                currentLine = [];
                lineCursorX = 0;
            }
            for (const g of wordGlyphs) {
                currentLine.push({
                    fontIndex: g.fontIndex,
                    glyphId: g.glyphId,
                    x: lineCursorX,
                    line: lines.length,
                    xAdvancePx: g.xAdvancePx,
                    xOffsetPx: g.xOffsetPx,
                    yOffsetPx: g.yOffsetPx,
                    isSpace: false,
                });
                lineCursorX += g.xAdvancePx;
            }
        }
        if (currentLine.length > 0) {
            lines.push(currentLine);
            lineWidths.push(lineCursorX);
        }
    }

    let totalWidth = 0;
    for (const w of lineWidths) {
        if (w > totalWidth) {
            totalWidth = w;
        }
    }
    const totalHeight = lines.length * lineHeightPx;

    // ── Bake final pixel positions and group by font, expanding COLR color glyphs into layers. ──
    const runGlyphs: PlacedGlyph[][] = fonts.map(() => []);
    const runIds: Set<number>[] = fonts.map(() => new Set<number>());
    const runIsColor: boolean[] = fonts.map(() => false);

    for (let li = 0; li < lines.length; li++) {
        const line = lines[li]!;
        const lw = lineWidths[li]!;
        let alignOffset = 0;
        if (textAlign === "center") {
            alignOffset = (totalWidth - lw) * 0.5;
        } else if (textAlign === "right") {
            alignOffset = totalWidth - lw;
        }
        // Y up in pixel space: line 0 sits at y=0, subsequent lines go negative. Pairs naturally
        // with em-space y-up glyph bounds so 3D scenes with a Y-up camera render text upright.
        const lineY = -li * lineHeightPx;
        for (const g of line) {
            const x = g.x + alignOffset + g.xOffsetPx;
            const y = lineY + g.yOffsetPx;
            const fi = g.fontIndex;
            // COLR expansion only applies to fallback (emoji) fonts.
            const layers = fi !== 0 ? expandColorGlyph(fonts[fi]!, g.glyphId) : null;
            if (layers) {
                runIsColor[fi] = true;
                for (const layer of layers) {
                    runGlyphs[fi]!.push({ glyphId: layer.glyphId, x, y, color: layer.color });
                    runIds[fi]!.add(layer.glyphId);
                }
            } else {
                runGlyphs[fi]!.push({ glyphId: g.glyphId, x, y });
                runIds[fi]!.add(g.glyphId);
            }
        }
    }

    const runs: LaidRun[] = [];
    for (let fi = 0; fi < fonts.length; fi++) {
        if (runGlyphs[fi]!.length === 0) {
            continue;
        }
        runs.push({
            fontIndex: fi,
            pixelsPerFontUnit: scales[fi]!,
            glyphs: runGlyphs[fi]!,
            glyphIds: runIds[fi]!,
            isColor: runIsColor[fi]!,
        });
    }

    return { runs, width: totalWidth, height: totalHeight };
}
