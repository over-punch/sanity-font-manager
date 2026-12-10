// Post-upload summary — results display with retry for failed fonts and typeface patch

import React, { useState, useCallback } from 'react';
import { Stack, Flex, Text, Card, Badge, Button, Box, Spinner } from '@overpunch/sanity-ui-compat';
import { CheckmarkCircleIcon, WarningOutlineIcon, ResetIcon } from '@overpunch/sanity-ui-compat/icons';
import { useConfettiText } from '@overpunch/confettitext/react';
import { updateTypefaceDocument } from '../utils/updateTypefaceDocument';

/** Celebration palette for the success burst */
const CONFETTI_COLORS = ['#ff5252', '#ffca28', '#66bb6a', '#42a5f5', '#ab47bc', '#ff7043', '#26c6da', '#ec407a'];

/**
 * Post-upload summary — shows execution results with retry options.
 */
export default function UploadSummary({
	plan,
	result,
	onClose,
	onRetry,
	client,
	docId,
	stylesObject,
	preferredStyleRef,
}) {
	const [retryingPatch, setRetryingPatch] = useState(false);
	const [patchRetryResult, setPatchRetryResult] = useState(null);

	const hasFailedFonts = result?.failedFonts?.length > 0;
	const hasTypefacePatchError = result?.typefacePatchError && !patchRetryResult?.success;
	// Fonts saved without their details (metadata, variable axes/instances) — the upload "worked" but the site can't use them yet.
	const hasMetadataMissing = result?.metadataMissing?.length > 0;
	const allSuccess = result?.success && !hasTypefacePatchError && !hasMetadataMissing;

	// Celebrate a clean upload by bursting the heading's own letters (confettitext.com). This summary
	// mounts once the run has finished, so the outcome is already known and 'mount' fires immediately;
	// anything short of a clean run stays 'manual' so nothing fires. The library skips the burst under
	// prefers-reduced-motion and marks its layer aria-hidden.
	const { ref: confettiRef } = useConfettiText({
		trigger: allSuccess ? 'mount' : 'manual',
		particleCount: 120,
		spread: 90,
		startVelocity: 34,
		scalar: 1.1,
		colors: CONFETTI_COLORS,
	});

	/** Retry the typeface document patch only */
	const handleRetryTypefacePatch = useCallback(async () => {
		if (!result || !client || !docId) return;
		setRetryingPatch(true);
		setPatchRetryResult(null);

		try {
			const subfamilies = {};
			const uniqueSubfamilies = new Set();
			for (const entry of Object.values(plan.fonts)) {
				if (entry.status === 'error') continue;
				subfamilies[entry.documentId] = entry.subfamily;
				if (entry.subfamily) uniqueSubfamilies.add(entry.subfamily);
			}

			await updateTypefaceDocument(
				docId,
				result.fontRefs || [],
				result.variableRefs || [],
				subfamilies,
				[...uniqueSubfamilies],
				stylesObject?.subfamilies || [],
				preferredStyleRef || {},
				{ weight: -100, style: 'Italic', _ref: result.fontRefs?.[0]?._ref || '' },
				stylesObject || {},
				client,
				() => {},
				() => {},
			);

			setPatchRetryResult({ success: true });
		} catch (err) {
			console.error('Typeface patch retry failed:', err);
			setPatchRetryResult({ success: false, error: err.message });
		}

		setRetryingPatch(false);
	}, [result, client, docId, plan, stylesObject, preferredStyleRef]);

	return (
		<Stack space={4}>
			{/* Header — on a clean run the heading's own letters burst as confetti */}
			<Box style={{ position: 'relative', borderRadius: 6, padding: allSuccess ? '22px 12px' : 0 }}>
				<Flex align="center" justify={allSuccess ? 'center' : 'flex-start'} gap={3} ref={(el) => el?.focus?.()} tabIndex={-1} style={{ position: 'relative', zIndex: 1 }}>
					{allSuccess ? (
						<CheckmarkCircleIcon style={{ color: '#43b649', fontSize: 34 }} />
					) : (
						<WarningOutlineIcon style={{ color: '#f03e2f', fontSize: 28 }} />
					)}
					<Text size={allSuccess ? 3 : 2} weight="semibold">
						<span ref={confettiRef}>{allSuccess ? 'Upload complete' : 'Upload Completed with Issues'}</span>
					</Text>
				</Flex>
			</Box>

			{/* Stats */}
			{result && (
				<Card border padding={4} radius={2}>
					<Stack space={3}>
						<Flex gap={2} wrap="wrap">
							{result.created > 0 && (
								<Badge tone="positive" fontSize={1}>
									{result.created} created
								</Badge>
							)}
							{result.updated > 0 && (
								<Badge tone="caution" fontSize={1}>
									{result.updated} updated
								</Badge>
							)}
							{result.failed > 0 && (
								<Badge tone="critical" fontSize={1}>
									{result.failed} failed
								</Badge>
							)}
							{result.skipped > 0 && (
								<Badge mode="outline" fontSize={1}>
									{result.skipped} skipped
								</Badge>
							)}
						</Flex>

						{/* Fonts planned as new that turned out to already exist. They were patched
						    rather than replaced, so nothing curated was lost — but the curator asked
						    for a new document and did not get one. */}
						{result.convertedToUpdate?.length > 0 && (
							<Stack space={2}>
								<Text size={1} weight="semibold" >
									{result.convertedToUpdate.length} font{result.convertedToUpdate.length === 1 ? '' : 's'} already existed
								</Text>
								<Text size={0} muted style={{ lineHeight: 1.6 }}>
									These were set to create a new document, but one was already at that ID. They were
									updated instead, keeping price, description and other curated fields.
								</Text>
								{result.convertedToUpdate.map(f => (
									<Text key={f.documentId} size={0} style={{ wordBreak: 'break-all' }}>
										{f.title} <span style={{ opacity: 0.6, fontFamily: 'monospace' }}>{f.documentId}</span>
									</Text>
								))}
							</Stack>
						)}

						{/* Fonts whose details could not be read. The files uploaded and the document exists,
						    but without metadata — and a variable font without axes or named instances
						    cannot be shown on the site until the data is rebuilt. */}
						{hasMetadataMissing && (
							<Card tone="caution" padding={3} radius={2} border>
								<Stack space={2}>
									<Text size={1} weight="semibold">
										{result.metadataMissing.length} font{result.metadataMissing.length === 1 ? '' : 's'} saved without {result.metadataMissing.length === 1 ? 'its' : 'their'} details
									</Text>
									<Text size={0} muted style={{ lineHeight: 1.6 }}>
										The files uploaded, but the font details (metrics, features, and for variable fonts the
										axes and named instances) could not be read. Open each font and rebuild its data from the
										files panel.
									</Text>
									{result.metadataMissing.map(f => (
										<Text key={f.documentId} size={0} style={{ wordBreak: 'break-all' }}>
											{f.title}{f.variableFont ? ' (variable)' : ''}{' '}
											<span style={{ opacity: 0.6, fontFamily: 'monospace' }}>{f.documentId}</span>
											<br />
											<span style={{ opacity: 0.7 }}>{f.error}</span>
										</Text>
									))}
								</Stack>
							</Card>
						)}
					</Stack>
				</Card>
			)}

			{/* Failed fonts */}
			{hasFailedFonts && (
				<Stack space={3}>
					<Flex align="center" justify="space-between">
						<Flex align="center" gap={2}>
							<Text size={1} weight="semibold">Failed Fonts</Text>
							<Badge tone="critical" fontSize={0}>{result.failedFonts.length}</Badge>
						</Flex>
						<Button
							mode="ghost"
							tone="primary"
							icon={ResetIcon}
							text="Retry Failed"
							fontSize={1}
							padding={2}
							onClick={() => onRetry(result.failedFonts.map(f => f.tempId).filter(Boolean))}
						/>
					</Flex>
					<Stack space={2}>
						{result.failedFonts.map((f, i) => (
							<Card key={i} tone="critical" border padding={3} radius={2}>
								<Stack space={2}>
									<Flex align="center" gap={2}>
										<Text size={1} weight="semibold">{f.title}</Text>
										{f.failedAt && f.failedAt !== 'unknown' && (
											<Badge tone="critical" fontSize={0} mode="outline">Failed at: {f.failedAt}</Badge>
										)}
									</Flex>
									<Text size={1}>{f.error}</Text>
								</Stack>
							</Card>
						))}
					</Stack>
				</Stack>
			)}

			{/* Typeface patch error */}
			{hasTypefacePatchError && (
				<Card tone="caution" border padding={4} radius={2}>
					<Stack space={3}>
						<Text size={1} weight="semibold">Typeface Document Not Updated</Text>
						<Text size={1}>
							{result.created + result.updated} font document{result.created + result.updated === 1 ? '' : 's'} created/updated successfully, but the typeface document could not be patched to reference them.
						</Text>
						<Text size={1} muted>{result.typefacePatchError}</Text>
						<Flex gap={2}>
							<Button
								mode="default"
								tone="primary"
								icon={retryingPatch ? undefined : ResetIcon}
								text={retryingPatch ? 'Retrying...' : 'Retry Typeface Patch'}
								disabled={retryingPatch}
								onClick={handleRetryTypefacePatch}
							/>
							{retryingPatch && <Spinner />}
						</Flex>
					</Stack>
				</Card>
			)}

			{/* Successful typeface patch retry */}
			{patchRetryResult?.success && (
				<Card tone="positive" border padding={3} radius={2}>
					<Text size={1}>Typeface document updated successfully on retry.</Text>
				</Card>
			)}

			{/* Failed typeface patch retry */}
			{patchRetryResult && !patchRetryResult.success && (
				<Card tone="critical" border padding={3} radius={2}>
					<Text size={1}>Retry failed: {patchRetryResult.error}</Text>
				</Card>
			)}

			{/* Close */}
			<Flex justify="flex-end">
				<Button
					mode="default"
					tone="primary"
					text="Close"
					onClick={onClose}
				/>
			</Flex>
		</Stack>
	);
}
