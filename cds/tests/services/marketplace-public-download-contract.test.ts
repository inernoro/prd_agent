import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url));
const api = path.join(repositoryRoot, 'prd-api/src/PrdAgent.Api/Controllers/Api');
const source = fs.readFileSync(path.join(api, 'MarketplaceSkillsOpenApiController.cs'), 'utf8');

describe('marketplace public download contract', () => {
  it('keeps every read endpoint explicitly anonymous', () => {
    for (const method of ['List', 'GetById', 'Tags', 'Fork', 'Download']) {
      expect(source).toMatch(new RegExp(`\\[AllowAnonymous\\][\\s\\S]{0,120} ${method}\\(`));
    }
  });

  it('returns an API download URL instead of exposing the storage URL', () => {
    expect(source).toContain('downloadUrl = BuildPublicDownloadUrl(skill.Id)');
    expect(source).toContain('zipUrl = BuildPublicDownloadUrl(s.Id)');
    expect(source).not.toContain('downloadUrl = skill.ZipUrl');
    expect(source).not.toContain('zipUrl = s.ZipUrl');
  });

  it('checks public access before reading the archive and returns a ZIP or a 502', () => {
    const download = source.match(/^([ \t]*)public async Task<IActionResult> Download\([\s\S]*?^\1\}/m)?.[0] ?? '';
    expect(download).toContain('.Find(x => x.Id == id && x.IsPublic)');
    expect(download).toMatch(/if \(skill == null\)\s+return NotFound\([\s\S]+bytes = await _archives\.ReadAsync\(skill, ct\)/);
    expect(download).toContain('return File(bytes, "application/zip"');
    expect(download).toContain('StatusCodes.Status502BadGateway');
    expect(download).toContain('SKILL_ARCHIVE_UNAVAILABLE');
  });

  it('uses configured asset storage for a same-bucket archive on a cache miss', () => {
    const reader = fs.readFileSync(path.join(api, 'MarketplaceSkills/MarketplaceArchiveReader.cs'), 'utf8');
    const archive = fs.readFileSync(path.join(api, 'MarketplaceSkills/MarketplaceSkillArchive.cs'), 'utf8');
    expect(source).toContain('MarketplaceArchiveReader _archives');
    expect(reader).toContain('IAssetStorage storage');
    expect(reader).toContain('MarketplaceSkillArchive.ReadAsync(skill, storage,');
    const sameBucket = archive.match(/if \(uri == null \|\| item\.ZipUrl == storage\.BuildUrlForKey\(item\.ZipKey\)\)\s*\{([^}]+)\}/);
    expect(sameBucket?.[1]).toContain('storage.TryDownloadBytesAsync(item.ZipKey, budget.Token)');
  });
});
