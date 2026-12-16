/**
 * Strict-boundary model-output filter ([ASSUMED A1] pending ratification):
 * the smallest defensible "Karpathy filter" — strip audit blocks before
 * parsing, require a strict shape (JSON verdict object preferred, the old
 * WINNER/SCORE/WHY shape as fallback), clamp the score to [0,1], strip
 * wikilink brackets from winner names, cap the rationale, and let only
 * parsed data fields survive as plain text. Malformed replies return null
 * (the model entry is dropped), never a guess-parsed verdict.
 *
 * Completion semantics (pinned in plan 10-04): a JSON `verdict` field must be
 * in the internal enum (WINNER names are note names and stay exempt); toggle
 * OFF relaxes only the strict shape - the bounded parse still requires an
 * in-enum verdict and a numeric score, never a guessed default. A leading
 * error string (the old CR-01 guard) is no answer at all, and matching runs
 * over a bounded leading slice so pathological replies stay linear-cost.
 */

const MAX_RATIONALE_CHARS = 500;
const MAX_MODEL_TEXT_CHARS = 8000;
const VERDICT_ENUM: ReadonlySet<string> = new Set(['STABLE', 'CONFLICT', 'UNCERTAIN', 'REJECTED']);
const ERROR_LEAD_RE = /^(?:status\s*:\s*error|error\s*[:-])/i;
const AUDIT_BLOCK = /<tribunal_audit\b[^>]*>[\s\S]*?<\/tribunal_audit\s*>/gi;

/** One parsed model reply: data fields only, plain text. */
export interface ParsedModelReply {
	verdict: string;
	confidence: number;
	rationale: string;
	winner?: string;
}

function stripAuditBlocks(text: string): string {
	const withoutBlocks = text.replace(AUDIT_BLOCK, ' ');
	// An unterminated audit opening swallows the rest: it was never body data.
	const open = withoutBlocks.search(/<tribunal_audit\b/i);
	return open >= 0 ? withoutBlocks.slice(0, open) : withoutBlocks;
}

function clampConfidence(raw: number): number {
	if (!Number.isFinite(raw)) return Number.NaN;
	const scaled = raw > 1 ? raw / 100 : raw;
	return Math.min(1, Math.max(0, scaled));
}

function cleanName(raw: string): string {
	return raw.replace(/\[\[|\]\]/g, '').trim().slice(0, 100);
}

function cleanRationale(raw: string): string {
	return raw.trim().slice(0, MAX_RATIONALE_CHARS);
}

function fromRecord(record: Record<string, unknown>): ParsedModelReply | null {
	const verdictRaw = record['verdict'] ?? record['winner'];
	const confidenceRaw = record['confidence'] ?? record['score'];
	const rationaleRaw = record['rationale'] ?? record['why'] ?? record['reason'];
	if (typeof verdictRaw !== 'string' || verdictRaw.trim() === '') return null;
	if (typeof confidenceRaw !== 'number') return null;
	if (typeof rationaleRaw !== 'string' || rationaleRaw.trim() === '') return null;
	const confidence = clampConfidence(confidenceRaw);
	if (Number.isNaN(confidence)) return null;
	let verdict: string;
	if (record['verdict'] !== undefined) {
		// The JSON verdict field is enum-pinned (case-normalized); the legacy
		// winner field below names a note, not a verdict, and stays exempt.
		const normalized = cleanName(verdictRaw).toUpperCase();
		if (!VERDICT_ENUM.has(normalized)) return null;
		verdict = normalized;
	} else {
		verdict = cleanName(verdictRaw);
		if (verdict === '') return null;
	}
	return { verdict, confidence, rationale: cleanRationale(rationaleRaw) };
}

function tryJson(text: string): ParsedModelReply | null {
	const candidates: string[] = [text];
	const first = text.indexOf('{');
	const last = text.lastIndexOf('}');
	if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate) as unknown;
			if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
				const reply = fromRecord(parsed as Record<string, unknown>);
				if (reply !== null) return reply;
			}
		} catch {
			// Not JSON: fall through to the strict shape below.
		}
	}
	return null;
}

const WINNER_RE =
	/WINNER:\s*(.+?)\s*\|\s*SCORE:\s*(\d+(?:\.\d+)?)\s*%?\s*\|\s*WHY:\s*([\s\S]+?)(?=\nRUNNERUP:|$)/i;

function tryWinnerShape(text: string): ParsedModelReply | null {
	const match = WINNER_RE.exec(text);
	if (match === null) return null;
	const winner = cleanName(match[1] ?? '');
	const score = Number(match[2]);
	const rationale = cleanRationale(match[3] ?? '');
	if (winner === '' || rationale === '' || !Number.isFinite(score)) return null;
	// WINNER-shape scores are percents by format: scale by /100
	// unconditionally (1% is 0.01 - clampConfidence's <=1 shortcut would
	// fabricate 100% confidence from it).
	const confidence = Math.min(1, Math.max(0, score / 100));
	if (Number.isNaN(confidence)) return null;
	return { verdict: winner, winner, confidence, rationale };
}

const LOOSE_VERDICT_RE = /\b(STABLE|CONFLICT|UNCERTAIN|REJECTED)\b/i;
/**
 * The loose score must be LABELLED (`score`/`confidence`): the first stray
 * number after the verdict (a date, a count, "3 links") is never confidence.
 */
const LOOSE_SCORE_RE = /(?:score|confidence)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(%)?/i;

function tryLoose(text: string): ParsedModelReply | null {
	const verdictMatch = LOOSE_VERDICT_RE.exec(text);
	if (verdictMatch === null) return null;
	// Toggle OFF relaxes the strict shape only: an in-enum verdict (regex
	// above) plus a labelled numeric score are still required - never a
	// guessed 0.5 and never a fabricated score from stray numbers.
	const verdictEnd = verdictMatch.index + verdictMatch[0].length;
	const scoreMatch = LOOSE_SCORE_RE.exec(text.slice(verdictEnd));
	if (scoreMatch === null) return null;
	const rawScore = Number(scoreMatch[1]);
	const confidence =
		scoreMatch[2] === '%' ? Math.min(1, Math.max(0, rawScore / 100)) : clampConfidence(rawScore);
	if (Number.isNaN(confidence)) return null;
	// Remove the verdict and the matched score BY INDEX (later range
	// first), so identical numbers elsewhere in the rationale survive.
	const scoreStart = verdictEnd + scoreMatch.index;
	const scoreEnd = scoreStart + scoreMatch[0].length;
	const withoutScore = text.slice(0, scoreStart) + text.slice(scoreEnd);
	const rationale = cleanRationale(
		(withoutScore.slice(0, verdictMatch.index) + withoutScore.slice(verdictEnd))
			.replace(/\bconfidence\b/gi, '')
			.replace(/\bscore\b/gi, ''),
	);
	if (rationale === '') return null;
	return { verdict: (verdictMatch[1] ?? '').toUpperCase(), confidence, rationale };
}

/**
 * Parses one raw model reply into data fields, or null when malformed.
 * `strict:false` (filter toggle off) additionally accepts a loose prose
 * verdict line; the strict shapes above are always tried first.
 */
export function parseModelReply(text: string, options?: { strict?: boolean }): ParsedModelReply | null {
	if (typeof text !== 'string') return null;
	// Bounded slice before any matching: pathological replies stay linear-cost.
	const body = stripAuditBlocks(text).slice(0, MAX_MODEL_TEXT_CHARS).trim();
	if (body === '') return null;
	// CR-01 guard: an error string is no answer, even if it quotes a verdict shape.
	if (ERROR_LEAD_RE.test(body)) return null;
	return tryJson(body) ?? tryWinnerShape(body) ?? (options?.strict === false ? tryLoose(body) : null);
}
