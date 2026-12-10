// Phase 2 executor — uploads assets, creates/updates font documents, patches the typeface document

import { nanoid } from 'nanoid';
import generateCssFile from './generateCssFile';
import generateFontData from './generateFontData';
import { parseVariableFontInstances } from './parseVariableFontInstances';
import { updateTypefaceDocument } from './updateTypefaceDocument';
import { generateWebAndSubset, collectFontsForGeneration } from './generateWebAndSubset';
import { generateTrialFonts, collectFontsForTrial, selectFontsWithNewSource, getTrialConfig } from './trialFonts';
import {
	FONT_STATUS,
	EXECUTION_STATUS,
	RECOMMENDATION,
	CONCURRENCY_LIMIT,
	MAX_RETRIES,
	backoffWithJitter,
} from './planTypes';

/**
 * fileInput fields the consuming site's fontWorker builds from `fileInput.woff2`. A new WOFF2 makes
 * every one of them stale, so a re-upload must not carry them over when it will rebuild them.
 */
const WOFF2_DERIVED_FIELDS = ['woff2_web', 'woff2_subset', 'css_subset'];

/**
 * Phase 2: Executes a finalized plan — uploads assets, creates/updates
 * font documents, patches the typeface document.
 *
 * Skips fonts with status 'error'. Caches asset references in progress
 * for idempotent retry on partial failure.
 *
 * @param {object} params
 * @param {object} params.plan - The reviewed and finalized UploadPlan
 * @param {object} params.client - Sanity client
 * @param {string} params.docId - Typeface document _id
 * @param {object} params.stylesObject - Existing typeface styles
 * @param {object} params.preferredStyleRef - Current preferredStyle reference
 * @param {function} params.onProgress - Execution progress callback
 * @returns {Promise<object>} ExecutionResult
 */
export async function executeUploadPlan({
	plan,
	client,
	docId,
	stylesObject = {},
	preferredStyleRef = {},
	onProgress,
}) {
	// Wall-clock origin for the phase timeline logged below. A batch upload has four sequential
	// phases and only the console can say which one a stalled run is sitting in.
	const runStart = Date.now();

	const result = {
		success: true,
		created: 0,
		updated: 0,
		failed: 0,
		skipped: 0,
		// Fonts planned as creates that turned out to have a document already at that _id. They were
		// patched rather than replaced — see the existence re-check in executeSingleFont.
		convertedToUpdate: [],
		// Fonts saved without their details (metadata, metrics, variable axes/instances) because reading
		// the font failed. Each is { title, documentId, variableFont, error }.
		metadataMissing: [],
		failedFonts: [],
		fontRefs: [],
		variableRefs: [],
		typefacePatchError: null,
	};

	// Build execution queue — skip fonts with processing errors
	const fontEntries = Object.values(plan.fonts);
	const queue = fontEntries.filter(entry => entry.status !== FONT_STATUS.ERROR);
	const skipped = fontEntries.filter(entry => entry.status === FONT_STATUS.ERROR);
	result.skipped = skipped.length;

	// Track per-font execution progress
	const progress = {};
	for (const entry of queue) {
		progress[entry.tempId] = {
			status: EXECUTION_STATUS.QUEUED,
			currentFile: null,
			filesComplete: 0,
			filesTotal: entry.files.length,
			assetRefs: {},
			error: null,
		};
	}

	if (onProgress) {
		onProgress({ type: 'execution-start', totalFonts: queue.length, skippedFonts: result.skipped });
	}

	// Process fonts with concurrency limit
	const chunks = [];
	for (let i = 0; i < queue.length; i += CONCURRENCY_LIMIT) {
		chunks.push(queue.slice(i, i + CONCURRENCY_LIMIT));
	}

	let newPreferredStyle = { weight: -100, style: 'Italic', _ref: '' };
	const subfamilies = {};
	const uniqueSubfamilies = new Set();
	// Font document id -> file formats uploaded for it in this run. The trial phase uses it to rebuild
	// only trials whose source file (OTF, or TTF with no OTF) actually changed.
	const uploadedFormats = new Map();

	for (const chunk of chunks) {
		const chunkResults = await Promise.allSettled(
			chunk.map(entry => executeSingleFont({
				entry,
				plan,
				client,
				progress,
				onProgress,
			}))
		);

		for (let i = 0; i < chunkResults.length; i++) {
			const chunkResult = chunkResults[i];
			const entry = chunk[i];

			if (chunkResult.status === 'fulfilled' && chunkResult.value) {
				const fontResult = chunkResult.value;

				if (fontResult.isNew) result.created++;
				else result.updated++;

				if (fontResult.convertedToUpdate) {
					result.convertedToUpdate.push({ title: entry.title, documentId: entry.documentId });
				}

				if (fontResult.metadataError) {
					result.metadataMissing.push({
						title: entry.title,
						documentId: fontResult.ref?._ref || entry.documentId,
						variableFont: !!entry.variableFont,
						error: fontResult.metadataError,
					});
				}

				// Track for typeface patch
				if (entry.variableFont) {
					result.variableRefs.push(fontResult.ref);
				} else {
					result.fontRefs.push(fontResult.ref);
				}

				// Track which formats this font received, for the trial phase
				uploadedFormats.set(
					fontResult.ref._ref,
					new Set(entry.files.map((file) => determineFileType(file)).filter(Boolean))
				);

				subfamilies[entry.documentId] = entry.subfamily;
				if (entry.subfamily) uniqueSubfamilies.add(entry.subfamily);

				// Track preferred style candidate
				if (entry.weight > newPreferredStyle.weight) {
					newPreferredStyle = {
						weight: entry.weight,
						style: entry.style,
						_ref: fontResult.ref._ref,
					};
				}
			} else {
				result.failed++;
				result.success = false;
				const errorMsg = chunkResult.reason?.message || chunkResult.value?.error || 'Unknown error';
				result.failedFonts.push({
					tempId: entry.tempId,
					title: entry.title,
					error: errorMsg,
					failedAt: progress[entry.tempId]?.status || 'unknown',
				});
			}
		}
	}

	console.log(`Upload phase: fonts done in ${Date.now() - runStart}ms — ${result.created} created, ${result.updated} updated, ${result.failed} failed`);

	// Patch the typeface document with new font references
	if (result.fontRefs.length > 0 || result.variableRefs.length > 0) {
		const patchStart = Date.now();
		try {
			if (onProgress) {
				onProgress({ type: 'typeface-patching' });
			}

			await updateTypefaceDocument(
				docId,
				result.fontRefs,
				result.variableRefs,
				subfamilies,
				[...uniqueSubfamilies],
				stylesObject?.subfamilies || [],
				preferredStyleRef,
				newPreferredStyle,
				stylesObject,
				client,
				(msg) => { if (onProgress) onProgress({ type: 'typeface-status', message: msg }); },
				(err) => { if (err) console.error('Typeface patch error flag set'); },
			);

			console.log(`Upload phase: typeface patched in ${Date.now() - patchStart}ms`);
			if (onProgress) {
				onProgress({ type: 'typeface-patched' });
			}
		} catch (err) {
			result.typefacePatchError = err.message;
			result.success = false;
			console.error(`Typeface patch failed after ${Date.now() - patchStart}ms:`, err.message);

			if (onProgress) {
				onProgress({ type: 'typeface-error', error: err.message });
			}
		}
	}

	// Build the DS-WEB web copies and display subsets, when the studio has opted in. Off by default:
	// it needs both the `fileInput.woff2_web`/`woff2_subset` schema fields AND a subset-capable
	// /api/sanity/fontWorker on the consuming site. Never fails the run — the fonts themselves are
	// already uploaded, so a missing derived file is a warning, not a failed upload.
	if (!plan.settings?.webAndSubset) {
		console.log(`Upload phase: web/subset generation is off for this studio — run complete in ${Date.now() - runStart}ms`);
	}

	if (plan.settings?.webAndSubset) {
		const subsetStart = Date.now();
		try {
			// Announce the phase change before the first read. Without this the UI keeps showing
			// 'Updating typeface document...' through several minutes of subset polling, which is
			// indistinguishable from the patch itself having hung.
			if (onProgress) {
				onProgress({ type: 'web-subset-collecting' });
			}

			// Only wait on `woff2_subset` where the studio says its fontWorker writes it. Otherwise
			// both the completeness check below and the verifier treat the web copy as the finish
			// line — see generateWebAndSubset for why requiring an absent field stalls every run.
			const requireSubset = plan.settings?.requireSubset === true;

			// Read back what actually landed rather than trusting the plan, and skip any font whose
			// derived files are already in place.
			const ids = [...result.fontRefs, ...result.variableRefs].map((r) => r._ref).filter(Boolean);
			const fonts = await collectFontsForGeneration({ client, ids, requireSubset });

			const summary = await generateWebAndSubset({
				client,
				siteUrl: plan.settings.siteUrl || process.env.SANITY_STUDIO_SITE_URL,
				fonts,
				requireSubset,
				onProgress: (p) => { if (onProgress) onProgress(p); },
			});
			result.webAndSubset = summary;
			console.log(`Upload phase: web/subset finished in ${Date.now() - subsetStart}ms`, summary);
		} catch (err) {
			console.warn(`Web/subset generation failed after ${Date.now() - subsetStart}ms:`, err.message);
			result.webAndSubset = { error: err.message };
		}
	}

	// Rebuild trial (DEMO) fonts when the studio sets SANITY_STUDIO_TRIAL_UNICODE_RANGE — but only for
	// fonts whose trial source was uploaded in this run: an OTF, or a TTF for a font with no OTF. Those
	// are forced, because a new source makes the stored trial out of date even though its range and
	// label still match. A batch of web formats alone never touches trials. Never fails the run.
	const desktopIds = [...result.fontRefs, ...result.variableRefs]
		.map((r) => r._ref)
		.filter((id) => id && (uploadedFormats.get(id)?.has('otf') || uploadedFormats.get(id)?.has('ttf')));

	if (plan.settings?.trialFonts && !desktopIds.length) {
		console.log('Upload phase: no OTF or TTF uploaded — trial fonts left unchanged');
	}

	if (plan.settings?.trialFonts && desktopIds.length) {
		const trialStart = Date.now();
		try {
			if (onProgress) {
				onProgress({ type: 'trial-collecting' });
			}

			const config = getTrialConfig();
			const candidates = await collectFontsForTrial({ client, ids: desktopIds, config, force: true });
			// A TTF uploaded to a font that has an OTF is not its trial source, so it is dropped here.
			const fonts = selectFontsWithNewSource(candidates, uploadedFormats);
			console.log(`Upload phase: ${fonts.length} of ${candidates.length} fonts had their trial source uploaded`);

			const summary = await generateTrialFonts({
				client,
				siteUrl: plan.settings.siteUrl || process.env.SANITY_STUDIO_SITE_URL,
				fonts,
				config,
				onProgress: (p) => { if (onProgress) onProgress(p); },
			});
			result.trialFonts = summary;
			console.log(`Upload phase: trial fonts finished in ${Date.now() - trialStart}ms`, summary);
		} catch (err) {
			console.warn(`Trial font generation failed after ${Date.now() - trialStart}ms:`, err.message);
			result.trialFonts = { error: err.message };
		}
	}

	console.log(`Upload run complete in ${Date.now() - runStart}ms`);

	if (onProgress) {
		onProgress({ type: 'execution-complete', result });
	}

	return result;
}

/**
 * Executes upload for a single font entry.
 * Exported for unit testing of the create-vs-update decision and the no-clobber patch.
 * @returns {Promise<{ ref: object, isNew: boolean }>}
 */
export async function executeSingleFont({ entry, plan, client, progress, onProgress }) {
	const fontProgress = progress[entry.tempId];
	fontProgress.status = EXECUTION_STATUS.UPLOADING_ASSETS;

	if (onProgress) {
		onProgress({ type: 'font-upload-start', tempId: entry.tempId, fontProgress: { ...fontProgress } });
	}

	// Determine action based on resolution
	const decision = entry.decisions.existingDocument;
	const userChoice = decision.userChoice;
	const recommendation = decision.recommendation;
	const shouldUpdate = userChoice === 'update' ||
		(!userChoice && (recommendation === RECOMMENDATION.USE_EXACT || recommendation === RECOMMENDATION.USE_CANDIDATE));
	const existingDoc = shouldUpdate
		? (decision.selectedCandidate || decision.exact || decision.candidates[0])
		: null;

	// Upload font files
	const fileInput = {};
	for (let j = 0; j < entry.files.length; j++) {
		const file = entry.files[j];
		const fileType = determineFileType(file);
		if (!fileType) continue;

		// Skip if already uploaded (idempotent retry)
		if (fontProgress.assetRefs[fileType]) {
			fileInput[fileType] = {
				_type: 'file',
				asset: { _type: 'reference', _ref: fontProgress.assetRefs[fileType] },
			};
			fontProgress.filesComplete++;
			continue;
		}

		fontProgress.currentFile = fileType;

		try {
			const assetFilename = plan.settings.preserveFileNames && entry.originalFilename
				? `${entry.originalFilename}.${fileType}`
				: `${entry.documentId}.${fileType}`;

			const baseAsset = await uploadWithRetry(
				() => client.assets.upload('file', file, { filename: assetFilename }),
			);

			// Override Sanity SHA1-dedup originalFilename if needed
			if (plan.settings.preserveFileNames && baseAsset.originalFilename !== assetFilename) {
				try {
					await client.patch(baseAsset._id).set({ originalFilename: assetFilename }).commit();
				} catch (renameErr) {
					console.warn('Could not rename asset:', renameErr.message);
				}
			}

			fileInput[fileType] = {
				_type: 'file',
				asset: { _type: 'reference', _ref: baseAsset._id },
			};
			fontProgress.assetRefs[fileType] = baseAsset._id;
			fontProgress.filesComplete++;

			if (onProgress) {
				onProgress({ type: 'file-uploaded', tempId: entry.tempId, fileType, fontProgress: { ...fontProgress } });
			}
		} catch (err) {
			fontProgress.status = EXECUTION_STATUS.ERROR;
			fontProgress.error = err.message;
			throw new Error(`Asset upload failed for ${fileType}: ${err.message}`);
		}
	}

	// Generate CSS from WOFF2 if available
	if (fileInput.woff2 || fileInput.woff) {
		fontProgress.status = EXECUTION_STATUS.GENERATING_CSS;
		try {
			const woff2File = entry.files.find(f => f.name.endsWith('.woff2') || f.name.endsWith('.woff'));
			if (woff2File) {
				const updatedFileInput = await generateCssFile({
					woff2File,
					fileInput,
					fileName: entry.documentId,
					fontName: entry.title,
					variableFont: entry.variableFont,
					weight: entry.weight,
					style: entry.style,
					client,
				});
				Object.assign(fileInput, updatedFileInput);

				if (onProgress) {
					onProgress({ type: 'css-generated', tempId: entry.tempId, fontProgress: { ...fontProgress } });
				}
			}
		} catch (err) {
			console.warn('CSS generation failed for', entry.title, '— document created without CSS:', err.message);
		}
	}

	// Generate font metadata. A failure here does not stop the document being created (the files are
	// uploaded and usable), but it IS reported back: a font without metadata — and above all a variable
	// font without axes/instances — breaks the site, and a console warning alone went unnoticed.
	let metadataError = null;
	if (fileInput.ttf || fileInput.otf) {
		fontProgress.status = EXECUTION_STATUS.GENERATING_METADATA;
		try {
			const ttfAssetRef = fileInput.ttf?.asset?._ref || fileInput.otf?.asset?._ref;
			if (ttfAssetRef) {
				// Parse the file already in memory rather than re-downloading the asset just uploaded.
				const localFile = entry.files.find(f => determineFileType(f) === 'ttf')
					|| entry.files.find(f => determineFileType(f) === 'otf');
				let fontBuffer = null;
				if (localFile && typeof localFile.arrayBuffer === 'function') {
					try {
						fontBuffer = await localFile.arrayBuffer();
					} catch (readErr) {
						console.warn('Could not read the local font file, falling back to the uploaded asset:', readErr.message);
					}
				}
				const metadata = await generateFontData({
					fileInput,
					fontKit: null,
					fontBuffer,
					fontFilename: localFile?.name,
					fontId: entry.documentId,
					client,
					commit: false, // Don't patch yet — we'll include in the document creation
				});
				Object.assign(entry, {
					metaData: metadata.metaData,
					metrics: metadata.metrics,
					variableAxes: metadata.variableAxes,
					variableInstances: metadata.variableInstances,
					opentypeFeatures: metadata.opentypeFeatures,
					characterSet: metadata.characterSet,
					glyphCount: metadata.glyphCount,
					variableFont: metadata.variableFont,
				});

				if (onProgress) {
					onProgress({ type: 'metadata-generated', tempId: entry.tempId, fontProgress: { ...fontProgress } });
				}
			}
		} catch (err) {
			metadataError = err?.message || String(err);
			console.warn('Metadata generation failed for', entry.title, ':', metadataError);
		}
	} else {
		metadataError = 'No TTF or OTF file was uploaded, so the font details could not be read.';
		console.warn('Metadata skipped for', entry.title, ':', metadataError);
	}

	// Create or update font document
	fontProgress.status = EXECUTION_STATUS.CREATING_DOCUMENT;

	// A create runs `createOrReplace`, which destroys whatever already lives at that _id. Resolution
	// alone cannot be trusted to rule that out: it runs once per file while the plan is built, so it
	// is stale for any font renamed during review, and it may have thrown outright (lookupFailed).
	// Re-check existence before EVERY create — if a document is there, patch it instead of replacing
	// it, and if the re-check itself fails, refuse the font rather than risk overwriting.
	let target = existingDoc;
	let treatAsUpdate = shouldUpdate && !!existingDoc;
	let convertedToUpdate = false;
	if (!treatAsUpdate) {
		try {
			target = await client.fetch(
				`*[_type == 'font' && (_id == $id || _id == $draftId || slug.current == $id)][0]{ _id, fileInput, metaData, metrics }`,
				{ id: entry.documentId, draftId: `drafts.${entry.documentId}` }
			);
			if (target?._id) {
				treatAsUpdate = true;
				convertedToUpdate = true;
				console.warn(`A document already exists at "${entry.documentId}" — patching it instead of replacing it for "${entry.title}".`);
			}
		} catch (recheckErr) {
			throw new Error(`The existence re-check failed for "${entry.title}" — skipped to avoid overwriting an existing document.`);
		}
	}

	const fontDocId = treatAsUpdate && target ? target._id : entry.documentId;
	const isNew = !treatAsUpdate;

	// Parsed values a re-upload legitimately refreshes: the font files + everything derived from the binary.
	const refreshFields = {
		fileInput,
		style: entry.style,
		variableFont: entry.variableFont,
		weightName: entry.weightName,
		subfamily: entry.subfamily,
		weight: entry.weight,
	};
	if (entry.metaData) refreshFields.metaData = entry.metaData;
	if (entry.metrics) refreshFields.metrics = entry.metrics;
	if (entry.variableAxes) refreshFields.variableAxes = entry.variableAxes;
	if (entry.variableInstances) refreshFields.variableInstances = entry.variableInstances;
	// A font that failed to parse still carries `{ chars: [], featureList: [] }`, which is truthy —
	// refreshing with it would wipe the document's real features and the foundry's feature names.
	if (entry.opentypeFeatures?.chars?.length) refreshFields.opentypeFeatures = entry.opentypeFeatures;
	if (entry.characterSet) refreshFields.characterSet = entry.characterSet;
	if (entry.glyphCount) refreshFields.glyphCount = entry.glyphCount;

	try {
		if (treatAsUpdate && target) {
			// Partial patch: only file/metadata fields change. Curator-owned fields (price, sell, slug, title,
			// typefaceName, description, scriptFileInput, variableInstanceReferences) are NOT in the set, so
			// `.set()` leaves them untouched — a re-upload of the binary can't reset a sold product's price/URL.
			// Keep any font-file formats that weren't part of this re-upload; fall back to existing metadata.
			// Files derived from the WOFF2 are the exception when a new WOFF2 landed and the studio rebuilds
			// them: carried over, they describe the OLD binary yet read as complete, so the web/subset phase
			// skipped every re-uploaded font and the site kept serving the previous design. Dropping them is
			// what makes collectFontsForGeneration pick the font up again.
			const woff2Replaced = !!refreshFields.fileInput.woff2;
			const dropDerived = woff2Replaced && plan.settings?.webAndSubset === true;
			if (target.fileInput) {
				Object.keys(target.fileInput).forEach(key => {
					if (dropDerived && WOFF2_DERIVED_FIELDS.includes(key)) return;
					if (!refreshFields.fileInput[key]) refreshFields.fileInput[key] = target.fileInput[key];
				});
				if (woff2Replaced && !dropDerived && WOFF2_DERIVED_FIELDS.some(key => target.fileInput[key])) {
					console.warn(`New WOFF2 for "${entry.title}" — its web/subset files were built from the previous one and web/subset generation is off for this studio, so they are now out of date.`);
				}
			}
			if (!refreshFields.metaData && target.metaData) refreshFields.metaData = target.metaData;
			if (!refreshFields.metrics && target.metrics) refreshFields.metrics = target.metrics;

			await client.patch(target._id).set(refreshFields).commit();
			console.log('Updated existing font (files/metadata only):', target._id, entry.title);
		} else {
			// New document — set the full shape, including the curator-owned fields.
			const fontDoc = {
				_id: fontDocId,
				_type: 'font',
				title: entry.title,
				slug: { _type: 'slug', current: fontDocId },
				typefaceName: plan.settings.typefaceTitle || entry.title,
				// With per-style pricing off, `sell` comes from the setting rather than the price —
				// otherwise a hidden (zero) price would set `sell: false` and silently remove the
				// type-tester buy button on every newly uploaded font.
				price: plan.settings.pricing === false ? 0 : plan.settings.price,
				sell: plan.settings.pricing === false
					? plan.settings.sell !== false
					: plan.settings.price > 0,
				normalWeight: true,
				...refreshFields,
			};
			await client.createOrReplace(fontDoc);
			console.log('Created new font:', fontDocId, entry.title);
		}

		fontProgress.status = EXECUTION_STATUS.COMPLETE;

		if (onProgress) {
			onProgress({ type: 'document-created', tempId: entry.tempId, isNew, fontProgress: { ...fontProgress } });
		}

		return {
			ref: {
				_key: nanoid(),
				_type: 'reference',
				_ref: fontDocId,
				_weak: true,
			},
			isNew,
			// True when the plan said "create" but a document was already sitting at that _id.
			// Surfaced in the summary so a rename that collided with live data is visible.
			convertedToUpdate,
			// Why the font's details could not be read, when they could not. A web-only re-upload of an
			// existing font keeps that document's metadata, so "no TTF/OTF" is reported for new documents only.
			metadataError: metadataError && (isNew || fileInput.ttf || fileInput.otf) ? metadataError : null,
		};
	} catch (err) {
		fontProgress.status = EXECUTION_STATUS.ERROR;
		fontProgress.error = err.message;
		throw new Error(`Document creation failed: ${err.message}`);
	}
}

/**
 * Determines the file type from a file's extension.
 * @param {File} file
 * @returns {string}
 */
function determineFileType(file) {
	if (file.name.endsWith('.ttf')) return 'ttf';
	if (file.name.endsWith('.otf')) return 'otf';
	if (file.name.endsWith('.woff')) return 'woff';
	if (file.name.endsWith('.woff2')) return 'woff2';
	if (file.name.endsWith('.eot')) return 'eot';
	if (file.name.endsWith('.svg')) return 'svg';
	return '';
}

/**
 * Uploads with exponential backoff + jitter on 429 responses.
 * @param {function} uploadFn - Async function to call
 * @returns {Promise<object>}
 */
async function uploadWithRetry(uploadFn) {
	for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
		try {
			return await uploadFn();
		} catch (err) {
			const is429 = err.statusCode === 429 || err.status === 429;
			if (is429 && attempt < MAX_RETRIES) {
				const delay = backoffWithJitter(attempt);
				console.warn(`Rate limited (429), retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES})`);
				await new Promise(resolve => setTimeout(resolve, delay));
			} else {
				throw err;
			}
		}
	}
}
