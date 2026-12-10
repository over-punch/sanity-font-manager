// Tests for where generateFontData reads the font from — supplied bytes skip the asset lookup and download
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLibFont } from './fixtures/mockLibFont';

vi.mock('../utils/parseFont', () => ({
	parseFont: vi.fn(async () => mockLibFont({
		name: { 1: 'MyFont', 2: 'Regular', 4: 'MyFont Regular', 6: 'MyFont-Regular' },
		head: { unitsPerEm: 1000 },
	})),
}));

import { parseFont } from '../utils/parseFont';
import generateFontData from '../utils/generateFontData';

beforeEach(() => {
	vi.clearAllMocks();
	globalThis.fetch = vi.fn(async () => { throw new Error('Network must not be used'); });
});

describe('generateFontData font source', () => {
	it('parses supplied bytes without querying or downloading the asset', async () => {
		const client = { fetch: vi.fn() };
		const buffer = new ArrayBuffer(16);

		const patch = await generateFontData({
			fileInput: { ttf: { asset: { _ref: 'file-abc-ttf' } } },
			fontBuffer: buffer,
			fontFilename: 'Humanoid-VF.ttf',
			fontId: 'font-x',
			client,
			commit: false,
		});

		expect(client.fetch).not.toHaveBeenCalled();
		expect(globalThis.fetch).not.toHaveBeenCalled();
		expect(parseFont).toHaveBeenCalledWith(buffer, 'Humanoid-VF.ttf');
		expect(patch.metaData).toBeDefined();
	});

	it('still throws a clear error when no bytes are given and the asset URL cannot be found', async () => {
		const client = { fetch: vi.fn(async () => []) };

		await expect(generateFontData({
			fileInput: { ttf: { asset: { _ref: 'file-missing-ttf' } } },
			fontId: 'font-x',
			client,
			commit: false,
		})).rejects.toThrow(/Font asset URL not found/);
	});
});
