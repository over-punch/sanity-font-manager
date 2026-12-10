// Extracts metadata, metrics, glyph count, OpenType features, and variable axes from a font and optionally patches the Sanity font document

import { parseFont } from './parseFont';
import { computeCedarsProfile } from './computeCedarsProfile';
import {
	getFontMetadata,
	getFontMetrics,
	getVariationAxes,
	getNamedInstances,
	getAllFeatureTags,
	getFeatureUiNames,
	getGlyphCount,
	getCharacterSet,
	getNameString,
} from './fontHelpers';

/**
 * Extracts metadata and metrics from a lib-font parsed font into plain objects.
 * Uses fontHelpers for all table access — no direct font.opentype.tables usage here.
 * @param {object} font - lib-font Font instance
 * @returns {{ metaData: Object, metrics: Object }}
 */
export function buildFontMetadata(font) {
	const metaData = getFontMetadata(font);
	// Strip "Version " prefix for consistency with existing Sanity documents
	if (metaData.version) {
		metaData.version = String(metaData.version).replaceAll('Version ', '');
	}
	const metrics = getFontMetrics(font);
	return { metaData, metrics };
}

/**
 * Builds the keyed `variableInstances` object from a font's named instances.
 * `inst.coordinates` are positional in FULL fvar axis order, but `variableAxes` has degenerate
 * (min==max) axes dropped — so coordinates must be mapped by the full fvar axis list, NOT by
 * Object.keys(variableAxes), or a pinned axis would shift every later value onto the wrong tag.
 * @param {object} font - lib-font Font instance
 * @param {object|null} variableAxes - non-degenerate axes keyed by tag (from getVariationAxes)
 * @param {Array} namedInstances - named instances (from getNamedInstances)
 * @returns {object|null} { [instanceName]: { [axisTag]: value } }, or null when not variable
 */
export function buildVariableInstances(font, variableAxes, namedInstances) {
	if (!namedInstances || namedInstances.length === 0 || !variableAxes) return null;
	const fvarAxes = font?.opentype?.tables?.fvar?.axes || [];
	const out = {};
	for (const inst of namedInstances) {
		const key = inst.name || inst.postScriptName || 'Unknown';
		const coord = {};
		if (fvarAxes.length === inst.coordinates.length) {
			fvarAxes.forEach((axis, index) => {
				if (variableAxes[axis.tag]) coord[axis.tag] = inst.coordinates[index];
			});
		} else {
			// Lengths disagree (unexpected) — fall back to positional over the kept axes.
			Object.keys(variableAxes).forEach((tag, index) => { coord[tag] = inst.coordinates[index]; });
		}
		out[key] = coord;
	}
	return out;
}

/**
 * Reads a font's metadata, metrics, features and variable axes/instances, and optionally patches the font document.
 * The font comes from, in order: `fontKit` (already parsed), `fontBuffer` (raw bytes), `url`, or the
 * TTF/OTF asset in `fileInput`. Passing `fontBuffer` skips the asset lookup and download entirely.
 * @param {object} args
 * @param {object} [args.fileInput] - the font document's fileInput (used to find the TTF/OTF asset URL)
 * @param {string} [args.url] - direct URL of the TTF/OTF file
 * @param {object} [args.fontKit] - an already-parsed lib-font Font
 * @param {ArrayBuffer} [args.fontBuffer] - raw TTF/OTF bytes, e.g. the local file being uploaded
 * @param {string} [args.fontFilename] - filename for `fontBuffer` (used for format detection)
 * @param {string} args.fontId - font document _id (a drafts. prefix is stripped)
 * @param {object} args.client - Sanity client
 * @param {boolean} [args.commit=true] - patch the document with the result
 * @returns {Promise<object>} the metadata patch
 */
export default async function generateFontData({ fileInput, url, fontKit, fontBuffer: providedBuffer, fontFilename, fontId, client, commit = true }) {
	if (fontId.startsWith('drafts.')) {
		fontId = fontId.replace('drafts.', '');
	}
	console.log('Generate font data:', fontId, commit);

	let srcUrl = null;
	if (providedBuffer) {
		// Bytes supplied by the caller — no asset URL is needed.
	} else if (!url || url == null) {
		// Use the TTF asset if present, otherwise fall back to the OTF (OTF-only uploads have no .ttf).
		const assetRef = fileInput.ttf?.asset?._ref || fileInput.otf?.asset?._ref;
		const rows = await client.fetch(`*[_id == $id]{url}`, { id: assetRef });
		if (!rows?.[0]?.url) {
			throw new Error(`Font asset URL not found for ${fontId} (asset ${assetRef || 'missing'})`);
		}
		srcUrl = rows[0].url;
	} else {
		srcUrl = url;
	}

	let font = fontKit;
	// Hoisted so the CEDARS+ step below can reuse the raw bytes (supplied, or fetched here).
	let fontBuffer = providedBuffer || null;
	if ((!fontKit || fontKit == null) && fontBuffer) {
		font = await parseFont(fontBuffer, fontFilename || `${fontId}.ttf`);
	} else if (!fontKit || fontKit == null) {
		const res = await fetch(srcUrl);
		fontBuffer = await res.arrayBuffer();
		font = await parseFont(fontBuffer, `${fontId}.ttf`);
	}

	const variableAxes = getVariationAxes(font);
	const namedInstances = getNamedInstances(font);

	// Keyed variableInstances object matching the Sanity document shape (see buildVariableInstances).
	const variableInstances = buildVariableInstances(font, variableAxes, namedInstances);

	console.log('Variable instances:', variableInstances);
	console.log('Variable axes:', variableAxes);

	const opentypeFeatures = getAllFeatureTags(font);
	// The foundry's own names for the stylistic sets and character variants, where it supplied any.
	const featureList = getFeatureUiNames(font);
	const glyphCount = getGlyphCount(font);
	const characterSet = getCharacterSet(font);

	const { metaData, metrics } = buildFontMetadata(font);

	// A font with real variation axes IS variable, even if it ships no named instances. (getVariationAxes
	// returns null when every axis is degenerate, so a non-null result means genuine axes.)
	const variableFont = variableAxes != null && Object.keys(variableAxes).length > 0;

	// CEDARS+ profile — best-effort enrichment. Wrapped so a failure here can never
	// block the font upload; the raw bytes are fetched only if we don't already have them.
	let cedarsPlus = null;
	try {
		if (!fontBuffer) {
			const res = await fetch(srcUrl);
			fontBuffer = await res.arrayBuffer();
		}
		cedarsPlus = computeCedarsProfile(fontBuffer);
	} catch (err) {
		console.warn('CEDARS profile computation failed:', err?.message || err);
	}

	let patch = {
		metrics: metrics,
		metaData: metaData,
		variableFont: variableFont,
		variableAxes: JSON.stringify(variableAxes),
		variableInstances: JSON.stringify(variableInstances),
		glyphCount: glyphCount,
		opentypeFeatures: { chars: opentypeFeatures, featureList: featureList },
		characterSet: { chars: characterSet },
		...(cedarsPlus ? { cedarsPlus } : {}),
	};

	console.log('Font data patch:', Object.keys(patch));
	if (commit) patch = await client.patch(fontId).set(patch).commit({ autoGenerateArrayKeys: true });
	return patch;
}
