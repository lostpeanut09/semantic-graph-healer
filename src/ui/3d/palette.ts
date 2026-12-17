/**
 * Community palette ranker and the swappable edge-color vocabulary.
 *
 * Pure data out: every function returns a normalized RGB triple, never a
 * string or markup (T-11-02). Community ids are arbitrary integers from the
 * worker, so colors come from a size rank - never from the raw id - and every
 * unknown or null community falls back to the neutral tail (T-11-01).
 */
import { compareCodeUnits } from '../../core/detection/id';
import type { EdgeKind } from '../../model/graph';
import { THREE_D_CONSTANTS } from './constants';
import type { EdgeColorConstants, PaletteConstants, Rgb } from './constants';

export type { Rgb };

/**
 * Ranks communities by member count (descending), tie-breaking on the
 * smallest member path by code units - so the rank map depends only on the
 * partition, never on Map insertion or discovery order.
 */
export function rankCommunities(
	communityByPath: ReadonlyMap<string, number | null>,
): ReadonlyMap<number, number> {
	const members = new Map<number, string[]>();
	for (const [path, community] of communityByPath) {
		if (community === null) continue;
		const group = members.get(community);
		if (group === undefined) members.set(community, [path]);
		else group.push(path);
	}

	const ordered = [...members.entries()].map(([id, paths]) => ({
		id,
		paths: paths.sort(compareCodeUnits),
	}));
	ordered.sort(
		(a, b) =>
			b.paths.length - a.paths.length || compareCodeUnits(a.paths[0] ?? '', b.paths[0] ?? ''),
	);

	const ranks = new Map<number, number>();
	ordered.forEach((group, rank) => ranks.set(group.id, rank));
	return ranks;
}

/** The rank-th Okabe-Ito color, or the neutral tail past the palette and for unknown ids. */
export function communityColor(
	community: number | null,
	ranks: ReadonlyMap<number, number>,
	palette: PaletteConstants = THREE_D_CONSTANTS.palette,
): Rgb {
	const rank = community === null ? undefined : ranks.get(community);
	const ranked = rank === undefined ? undefined : palette.okabeIto[rank];
	const picked = ranked ?? palette.neutralTail;
	return { r: picked.r, g: picked.g, b: picked.b };
}

/** Edge styling seam: kind and confidence in, one color out. */
export type EdgeColorFn = (kind: EdgeKind, confidence: number) => Rgb;

/**
 * Default vocabulary: each kind keeps its base hue, confidence drives HSL
 * lightness between the configured bounds. Out-of-range and non-finite
 * confidence clamp (non-finite to the dimmest color).
 */
export function defaultEdgeColor(
	kind: EdgeKind,
	confidence: number,
	constants: EdgeColorConstants = THREE_D_CONSTANTS.edgeColor,
): Rgb {
	const clamped = clamp01(Number.isFinite(confidence) ? confidence : 0);
	const lightness =
		constants.minLightness + clamped * (constants.maxLightness - constants.minLightness);
	return withLightness(constants.kindBases[kind], lightness);
}

/** Ghost node color: the palette's neutral ghost tone. */
export function ghostColor(
	palette: PaletteConstants = THREE_D_CONSTANTS.palette,
): Rgb {
	return { r: palette.ghost.r, g: palette.ghost.g, b: palette.ghost.b };
}

/** Clamp into 0..1; NaN and negatives become 0. */
function clamp01(value: number): number {
	if (!(value > 0)) return 0;
	return value < 1 ? value : 1;
}

/** Same hue and saturation, the given lightness. */
function withLightness(base: Rgb, lightness: number): Rgb {
	const { h, s } = rgbToHsl(base);
	return hslToRgb(h, s, lightness);
}

function rgbToHsl({ r, g, b }: Rgb): { h: number; s: number; l: number } {
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const l = (max + min) / 2;
	const delta = max - min;
	if (delta === 0) return { h: 0, s: 0, l };
	const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
	let h: number;
	if (max === r) h = (g - b) / delta + (g < b ? 6 : 0);
	else if (max === g) h = (b - r) / delta + 2;
	else h = (r - g) / delta + 4;
	return { h: h / 6, s, l };
}

function hslToRgb(h: number, s: number, l: number): Rgb {
	if (s === 0) return { r: l, g: l, b: l };
	const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
	const p = 2 * l - q;
	const channel = (t: number): number => {
		let hue = t;
		if (hue < 0) hue += 1;
		if (hue > 1) hue -= 1;
		if (hue < 1 / 6) return p + (q - p) * 6 * hue;
		if (hue < 1 / 2) return q;
		if (hue < 2 / 3) return p + (q - p) * (2 / 3 - hue) * 6;
		return p;
	};
	return { r: channel(h + 1 / 3), g: channel(h), b: channel(h - 1 / 3) };
}
