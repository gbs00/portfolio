import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {buildSite, projectRoot} from './build.mjs';
import {collectProjectAssets, normalizeProjects} from './lib/projects.mjs';
import {MAX_IMAGE_BYTES, MEDIA_PIPELINE_VERSION, inspectImage, processImage} from './lib/media.mjs';
import {
  createNotionClient,
  downloadMediaBuffer,
  extractPageMetadata,
  fetchPageBodyAst,
  isUuid,
  normalizeUuid,
  validateDataSourceSchema,
} from './lib/notion.mjs';
import {createStage, readJson, replacePaths, writeJson} from './lib/files.mjs';

const VALID_STATUSES = new Set(['Published', 'Draft', 'Archived']);
const LEGACY_FEISHU_ID_RE = /^rec[A-Za-z0-9]{10,}$/;

const sha256Buffer = buffer => createHash('sha256').update(buffer).digest('hex');
const sha256File = filename => sha256Buffer(fs.readFileSync(filename));

function readNotionConfig(root) {
  const filename = path.join(root, '.local/notion.json');
  const local = fs.existsSync(filename) ? readJson(filename) : {};
  return {
    token: process.env.NOTION_TOKEN || local.token,
    dataSourceId: process.env.NOTION_DATA_SOURCE_ID || local.dataSourceId,
    allowSlugChange: process.env.ALLOW_SLUG_CHANGE === '1',
  };
}

function readExistingManifest(filename) {
  if (!fs.existsSync(filename)) return {version: 0, files: {}};
  const data = readJson(filename);
  if (!data || typeof data !== 'object' || typeof data.files !== 'object' || data.files === null) {
    return {version: 0, files: {}};
  }
  return {version: Number(data.version) || 0, files: data.files};
}

function sortedManifest(manifest) {
  const sortedFiles = Object.fromEntries(
    Object.entries(manifest.files).sort(([a], [b]) => a.localeCompare(b)),
  );
  return {version: manifest.version, files: sortedFiles};
}

function findReusableAsset(existingAssetsDir, {kind, slug, expectedName}, sourceSha256, manifest) {
  if (manifest.version !== MEDIA_PIPELINE_VERSION) return null;
  const candidates = kind === 'cover'
    ? [[expectedName, manifest.files[expectedName]]]
    : Object.entries(manifest.files).filter(([name]) => name.startsWith(`${slug}_body_`));

  for (const [filename, entry] of candidates) {
    // Only reuse entries that have gone through Pillow sanitization (never bypass sanitization via legacy baselines).
    if (!entry || entry.sanitized !== true || entry.sourceSha256 !== sourceSha256) continue;
    const existingPath = path.join(existingAssetsDir, filename);
    if (!fs.existsSync(existingPath)) continue;
    const existingSize = fs.statSync(existingPath).size;
    if (existingSize <= 0 || existingSize > MAX_IMAGE_BYTES) continue;
    if (sha256File(existingPath) !== entry.sha256) continue;
    if (entry.thumbnail) {
      const thumbPath = path.join(existingAssetsDir, entry.thumbnail);
      if (!fs.existsSync(thumbPath)) continue;
      const thumbSize = fs.statSync(thumbPath).size;
      if (thumbSize <= 0 || thumbSize > MAX_IMAGE_BYTES) continue;
      if (sha256File(thumbPath) !== entry.thumbnailSha256) continue;
    }
    return {filename, entry};
  }
  return null;
}

function reserveStageFilename(writtenTargets, filename, ownerLabel) {
  if (writtenTargets.has(filename)) {
    throw new Error(`Asset filename collision detected for "${filename}" (${ownerLabel} conflicts with ${writtenTargets.get(filename)}).`);
  }
  writtenTargets.set(filename, ownerLabel);
}

function verifyAndCopyFrozenAsset(project, filename, thumbnailName, existingAssetsDir, stagedAssetsDir, existingManifest, nextManifest, writtenTargets) {
  const source = path.join(existingAssetsDir, filename);
  if (!fs.existsSync(source)) {
    throw new Error(`${project.title}: missing frozen asset ${filename}.`);
  }
  const actualHash = sha256File(source);
  const existingEntry = existingManifest.files[filename];
  if (existingEntry) {
    if (actualHash !== existingEntry.sha256) {
      throw new Error(`${project.title}: frozen asset ${filename} failed SHA-256 integrity check.`);
    }
    if (thumbnailName) {
      const thumbSource = path.join(existingAssetsDir, thumbnailName);
      if (!fs.existsSync(thumbSource)) {
        throw new Error(`${project.title}: missing frozen thumbnail ${thumbnailName}.`);
      }
      const thumbHash = sha256File(thumbSource);
      if (existingEntry.thumbnail !== thumbnailName || thumbHash !== existingEntry.thumbnailSha256) {
        throw new Error(`${project.title}: frozen thumbnail ${thumbnailName} failed SHA-256 integrity check.`);
      }
    }
    // Enforce unified 5MB limit and full frame decodability on frozen assets.
    inspectImage(source, {maxBytes: MAX_IMAGE_BYTES});
    if (thumbnailName) {
      inspectImage(path.join(existingAssetsDir, thumbnailName), {maxBytes: MAX_IMAGE_BYTES});
    }
    nextManifest.files[filename] = structuredClone(existingEntry);
  } else {
    // Legacy baseline without prior manifest: enforce 5MB + decodability, mark sanitized=false so Published re-sanitizes.
    const info = inspectImage(source, {maxBytes: MAX_IMAGE_BYTES});
    let thumbInfo = null;
    if (thumbnailName) {
      const thumbSource = path.join(existingAssetsDir, thumbnailName);
      if (!fs.existsSync(thumbSource)) {
        throw new Error(`${project.title}: missing frozen thumbnail ${thumbnailName}.`);
      }
      thumbInfo = inspectImage(thumbSource, {maxBytes: MAX_IMAGE_BYTES});
    }
    nextManifest.files[filename] = {
      sanitized: false,
      sourceSha256: info.sha256,
      sha256: info.sha256,
      width: info.width,
      height: info.height,
      thumbnail: thumbnailName || null,
      thumbnailSha256: thumbInfo ? thumbInfo.sha256 : null,
      thumbnailWidth: thumbInfo ? thumbInfo.width : null,
      thumbnailHeight: thumbInfo ? thumbInfo.height : null,
    };
  }

  for (const name of [filename, thumbnailName].filter(Boolean)) {
    reserveStageFilename(writtenTargets, name, `frozen:${project.slug}`);
    fs.copyFileSync(path.join(existingAssetsDir, name), path.join(stagedAssetsDir, name));
  }
}

function copyFrozenAssets(project, existingAssetsDir, stagedAssetsDir, existingManifest, nextManifest, writtenTargets) {
  const seenInProject = new Set();
  const copyOnce = (file, thumb) => {
    const key = `${file}|${thumb || ''}`;
    if (seenInProject.has(key)) return;
    seenInProject.add(key);
    verifyAndCopyFrozenAsset(project, file, thumb, existingAssetsDir, stagedAssetsDir, existingManifest, nextManifest, writtenTargets);
  };
  if (project.image) copyOnce(project.image, project.thumbnail || null);
  const visitBlocks = blocks => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'image') copyOnce(block.file, block.thumbnail || null);
      if (Array.isArray(block.children)) visitBlocks(block.children);
      if (Array.isArray(block.items)) {
        for (const item of block.items) {
          if (Array.isArray(item?.children)) visitBlocks(item.children);
        }
      }
    }
  };
  visitBlocks(project.body);
}

function coverLocationFingerprint(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return sha256Buffer(Buffer.from(`${parsed.origin}${parsed.pathname}`)).slice(0, 16);
  } catch {
    return null;
  }
}

function buildConsistencySignature(pages, presentOptional) {
  const map = new Map();
  for (const page of pages) {
    const meta = extractPageMetadata(page, {presentOptional});
    if (map.has(meta.id)) {
      throw new Error(`Duplicate Notion page UUID returned in query: ${meta.id}.`);
    }
    if (!meta.inTrash && !meta.lastEditedTime) {
      throw new Error(`Notion page "${meta.title || meta.id}" is missing last_edited_time.`);
    }
    map.set(meta.id, JSON.stringify([
      meta.inTrash,
      meta.status,
      meta.lastEditedTime,
      meta.slug,
      meta.displayOrder,
      meta.title,
      meta.url,
      meta.summary,
      meta.tags,
      meta.format ?? null,
      meta.headline ?? null,
      meta.kicker ?? null,
      meta.action ?? null,
      meta.destination ?? null,
      meta.coverType ?? null,
      meta.coverName ?? null,
      coverLocationFingerprint(meta.coverUrl),
    ]));
  }
  return map;
}

function assertConsistentPass(before, after) {
  if (before.size !== after.size) {
    throw new Error('Notion data source changed during sync (page count changed). Retry the sync.');
  }
  for (const [id, signature] of before) {
    if (after.get(id) !== signature) {
      throw new Error(`Notion page ${id} changed during sync. Retry the sync.`);
    }
  }
}

function verifyStagedManifestIntegrity(stagedAssetsDir, manifest, expectedAssets) {
  const actualAssets = new Set(fs.readdirSync(stagedAssetsDir));
  for (const name of actualAssets) {
    if (!expectedAssets.has(name)) {
      throw new Error(`Unreferenced staged asset detected: ${name}.`);
    }
  }
  for (const name of expectedAssets) {
    if (!actualAssets.has(name)) {
      throw new Error(`Referenced asset missing from stage: ${name}.`);
    }
  }
  const verifiedFiles = new Set();
  for (const [filename, entry] of Object.entries(manifest.files)) {
    const filePath = path.join(stagedAssetsDir, filename);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Staged asset ${filename} is missing.`);
    }
    const fileSize = fs.statSync(filePath).size;
    if (fileSize <= 0 || fileSize > MAX_IMAGE_BYTES) {
      throw new Error(`Staged asset ${filename} exceeds maximum size of ${MAX_IMAGE_BYTES} bytes.`);
    }
    if (sha256File(filePath) !== entry.sha256) {
      throw new Error(`Staged asset ${filename} does not match manifest SHA-256.`);
    }
    verifiedFiles.add(filename);
    if (entry.thumbnail) {
      const thumbPath = path.join(stagedAssetsDir, entry.thumbnail);
      if (!fs.existsSync(thumbPath)) {
        throw new Error(`Staged thumbnail ${entry.thumbnail} is missing.`);
      }
      const thumbSize = fs.statSync(thumbPath).size;
      if (thumbSize <= 0 || thumbSize > MAX_IMAGE_BYTES) {
        throw new Error(`Staged thumbnail ${entry.thumbnail} exceeds maximum size of ${MAX_IMAGE_BYTES} bytes.`);
      }
      if (sha256File(thumbPath) !== entry.thumbnailSha256) {
        throw new Error(`Staged thumbnail ${entry.thumbnail} does not match manifest SHA-256.`);
      }
      verifiedFiles.add(entry.thumbnail);
    }
  }
  for (const name of actualAssets) {
    if (!verifiedFiles.has(name)) {
      throw new Error(`Staged asset ${name} is missing a manifest integrity record.`);
    }
  }
}

export async function syncNotion({
  root = projectRoot,
  config = readNotionConfig(root),
  fetchImpl = fetch,
  sleep,
  client: providedClient,
  downloadMedia = (url) => downloadMediaBuffer(url, {fetchImpl, maxBytes: MAX_IMAGE_BYTES}),
} = {}) {
  const dataSourceId = normalizeUuid(config.dataSourceId);
  if (!dataSourceId) throw new Error('Configure NOTION_DATA_SOURCE_ID (or .local/notion.json).');
  const client = providedClient || createNotionClient({token: config.token, fetchImpl, sleep});

  const projectsFile = path.join(root, 'data/projects.json');
  const manifestFile = path.join(root, 'data/media-manifest.json');
  const existingAssetsDir = path.join(root, 'public/assets');
  const existingRecords = fs.existsSync(projectsFile) ? normalizeProjects(readJson(projectsFile)) : [];
  const existingManifest = readExistingManifest(manifestFile);

  const existingByUuid = new Map();
  const legacyBySlug = new Map();
  for (const record of existingRecords) {
    const uuid = normalizeUuid(record.id);
    if (uuid) {
      if (existingByUuid.has(uuid)) {
        throw new Error(`Existing snapshot contains duplicate equivalent UUIDs for "${uuid}".`);
      }
      existingByUuid.set(uuid, record);
    } else if (LEGACY_FEISHU_ID_RE.test(record.id)) {
      legacyBySlug.set(record.slug, record);
    } else {
      throw new Error(`Existing snapshot record "${record.slug}" has an unrecognized id format "${record.id}".`);
    }
  }

  const dataSource = await client.getDataSource(dataSourceId);
  const {filterProperties, presentOptional} = validateDataSourceSchema(dataSource);
  // Protect against accidental deletion/renaming of the Cover column when existing projects have covers.
  if (!presentOptional.has('Cover') && existingRecords.some(record => record.image != null)) {
    throw new Error('Notion data source is missing the "Cover" property while existing projects have cover images.');
  }

  const rawPages = await client.queryDataSource(dataSourceId, {filterProperties});
  const firstPass = buildConsistencySignature(rawPages, presentOptional);

  const pages = rawPages.map(page => extractPageMetadata(page, {presentOptional})).filter(page => !page.inTrash);
  const seenExistingKeys = new Set();
  const matchedLegacySlugs = new Set();
  const warnings = [];

  for (const page of pages) {
    if (!VALID_STATUSES.has(page.status)) {
      throw new Error(`Notion page "${page.title || page.id}" has invalid Status "${page.status}". Expected Draft, Published, or Archived.`);
    }
  }

  const stage = createStage(root, 'sync-notion-');
  const stagedAssets = path.join(stage, 'assets');
  const stagedDownloads = path.join(stage, 'downloads');
  const nextManifest = {version: MEDIA_PIPELINE_VERSION, files: {}};
  const writtenTargets = new Map();
  let downloaded = 0;
  let reused = 0;

  async function ingestImage(url, {kind, slug}) {
    const rawBuffer = await downloadMedia(url);
    if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
      throw new Error(`${slug}: empty image download.`);
    }
    if (rawBuffer.length > MAX_IMAGE_BYTES) {
      throw new Error(`${slug}: downloaded image exceeds ${MAX_IMAGE_BYTES} bytes limit.`);
    }
    downloaded += 1;
    const sourceSha256 = sha256Buffer(rawBuffer);
    const tempDownload = path.join(stagedDownloads, `${downloaded}-${sourceSha256.slice(0, 12)}`);
    fs.writeFileSync(tempDownload, rawBuffer);
    const info = inspectImage(tempDownload, {maxBytes: MAX_IMAGE_BYTES});

    const filename = kind === 'cover'
      ? `${slug}${info.ext}`
      : `${slug}_body_${sourceSha256.slice(0, 8)}${info.ext}`;

    // Reuse if the exact same body image was already staged for this project during this run.
    if (kind === 'body') {
      const stagedHit = Object.entries(nextManifest.files).find(
        ([name, entry]) => name.startsWith(`${slug}_body_`) && entry.sourceSha256 === sourceSha256,
      );
      if (stagedHit) {
        const [hitName, hitEntry] = stagedHit;
        reused += 1;
        const result = {file: hitName, width: hitEntry.width, height: hitEntry.height};
        if (hitEntry.thumbnail) {
          result.thumbnail = hitEntry.thumbnail;
          result.thumbnailWidth = hitEntry.thumbnailWidth;
          result.thumbnailHeight = hitEntry.thumbnailHeight;
        }
        return result;
      }
    }

    const reusable = findReusableAsset(existingAssetsDir, {kind, slug, expectedName: filename}, sourceSha256, existingManifest);
    if (reusable) {
      const {filename: reusedName, entry} = reusable;
      reserveStageFilename(writtenTargets, reusedName, `${kind}:${slug}`);
      fs.copyFileSync(path.join(existingAssetsDir, reusedName), path.join(stagedAssets, reusedName));
      if (entry.thumbnail) {
        reserveStageFilename(writtenTargets, entry.thumbnail, `${kind}-preview:${slug}`);
        fs.copyFileSync(path.join(existingAssetsDir, entry.thumbnail), path.join(stagedAssets, entry.thumbnail));
      }
      nextManifest.files[reusedName] = structuredClone(entry);
      reused += 1;
      const result = {file: reusedName, width: entry.width, height: entry.height};
      if (entry.thumbnail) {
        result.thumbnail = entry.thumbnail;
        result.thumbnailWidth = entry.thumbnailWidth;
        result.thumbnailHeight = entry.thumbnailHeight;
      }
      return result;
    }

    // Process into isolated temp paths first so we never clobber an already-staged file on collision.
    const processDir = fs.mkdtempSync(path.join(stagedDownloads, 'proc-'));
    const tempOut = path.join(processDir, filename);
    const previewBase = filename.replace(/\.[^.]+$/, '');
    const tempPreview = path.join(processDir, `${previewBase}_preview.jpg`);
    const processed = processImage(tempDownload, tempOut, tempPreview, {maxBytes: MAX_IMAGE_BYTES});

    const finalName = kind === 'body' && processed.sha256.slice(0, 8) !== sourceSha256.slice(0, 8)
      ? `${slug}_body_${processed.sha256.slice(0, 8)}${processed.ext}`
      : filename;
    const finalPreview = processed.thumbnail
      ? `${finalName.replace(/\.[^.]+$/, '')}_preview.jpg`
      : null;

    reserveStageFilename(writtenTargets, finalName, `${kind}:${slug}`);
    fs.renameSync(tempOut, path.join(stagedAssets, finalName));
    if (finalPreview) {
      reserveStageFilename(writtenTargets, finalPreview, `${kind}-preview:${slug}`);
      fs.renameSync(tempPreview, path.join(stagedAssets, finalPreview));
    }

    nextManifest.files[finalName] = {
      sanitized: true,
      sourceSha256,
      sha256: processed.sha256,
      width: processed.width,
      height: processed.height,
      thumbnail: finalPreview,
      thumbnailSha256: finalPreview ? processed.thumbnailSha256 : null,
      thumbnailWidth: finalPreview ? processed.thumbnailWidth : null,
      thumbnailHeight: finalPreview ? processed.thumbnailHeight : null,
    };

    const result = {file: finalName, width: processed.width, height: processed.height};
    if (finalPreview) {
      result.thumbnail = finalPreview;
      result.thumbnailWidth = processed.thumbnailWidth;
      result.thumbnailHeight = processed.thumbnailHeight;
    }
    return result;
  }

  try {
    fs.mkdirSync(stagedAssets, {recursive: true});
    fs.mkdirSync(stagedDownloads, {recursive: true});

    const finalProjects = [];
    for (const page of pages) {
      let existing = existingByUuid.get(page.id) ?? null;
      let existingKey = existing ? `uuid:${page.id}` : null;

      if (!existing && legacyBySlug.size > 0 && page.slug && legacyBySlug.has(page.slug)) {
        if (matchedLegacySlugs.has(page.slug)) {
          throw new Error(`Multiple Notion pages matched legacy slug "${page.slug}".`);
        }
        existing = legacyBySlug.get(page.slug);
        existingKey = `legacy:${page.slug}`;
        matchedLegacySlugs.add(page.slug);
      }

      if (existingKey) seenExistingKeys.add(existingKey);

      if (page.status === 'Archived') {
        continue;
      }

      if (page.status === 'Draft') {
        if (!existing) continue;
        // Freeze the prior published snapshot completely; only upgrade legacy recId to Notion UUID on first migration.
        const frozen = structuredClone(existing);
        if (!isUuid(frozen.id)) frozen.id = page.id;
        copyFrozenAssets(frozen, existingAssetsDir, stagedAssets, existingManifest, nextManifest, writtenTargets);
        finalProjects.push(frozen);
        continue;
      }

      // Status === 'Published'
      const label = page.title || page.slug || page.id;
      if (existing && existing.slug !== page.slug && !config.allowSlugChange) {
        throw new Error(`${label}: slug changed from "${existing.slug}" to "${page.slug}". Set ALLOW_SLUG_CHANGE=1 if intentional.`);
      }
      if (!page.slug || !/^[a-z0-9-]+$/.test(page.slug)) {
        throw new Error(`${label}: Published page requires a valid lowercase Slug.`);
      }
      if (!page.title) {
        throw new Error(`${label}: Published page requires a non-empty Name.`);
      }

      let cover = null;
      if (page.coverType) {
        if (page.coverType !== 'file') {
          throw new Error(`${label}: Cover must be a Notion-hosted file (external URLs are not allowed).`);
        }
        if (!page.coverUrl) {
          throw new Error(`${label}: Notion-hosted Cover is missing a download URL.`);
        }
        cover = await ingestImage(page.coverUrl, {kind: 'cover', slug: page.slug});
      }

      const body = await fetchPageBodyAst(client, page.id, {
        projectTitle: page.title,
        warnings,
        resolveImage: (imageUrl) => ingestImage(imageUrl, {kind: 'body', slug: page.slug}),
      });

      const entry = {
        id: page.id,
        slug: page.slug,
        title: page.title,
        visible: true,
        displayOrder: page.displayOrder,
        summary: page.summary,
        url: page.url,
        tags: page.tags,
        image: cover ? cover.file : null,
        imageAlt: `${page.title}预览`,
      };
      if (cover) {
        entry.width = cover.width;
        entry.height = cover.height;
        if (cover.thumbnail) {
          entry.thumbnail = cover.thumbnail;
          entry.thumbnailWidth = cover.thumbnailWidth;
          entry.thumbnailHeight = cover.thumbnailHeight;
        }
      }
      for (const field of ['format', 'kicker', 'headline', 'destination', 'action']) {
        if (page[field]) entry[field] = page[field];
      }
      entry.body = body;
      finalProjects.push(entry);
    }

    // Abort if any previously published record disappeared without being explicitly Archived.
    const missing = [];
    for (const [uuid, record] of existingByUuid) {
      if (!seenExistingKeys.has(`uuid:${uuid}`)) missing.push(`${record.slug} (${uuid})`);
    }
    for (const [slug, record] of legacyBySlug) {
      if (!seenExistingKeys.has(`legacy:${slug}`)) missing.push(`${slug} (${record.id})`);
    }
    if (missing.length > 0) {
      throw new Error(`Missing previously published project(s) from Notion query (use Status=Archived to remove): ${missing.join(', ')}.`);
    }

    if (finalProjects.length === 0) {
      throw new Error('Sync produced zero visible projects. Aborting to protect the live site.');
    }

    const normalized = normalizeProjects(finalProjects);
    const finalManifest = sortedManifest(nextManifest);

    // Verify 1:1 reference consistency AND SHA-256 integrity of every staged file before building or swapping.
    verifyStagedManifestIntegrity(stagedAssets, finalManifest, collectProjectAssets(normalized));

    // Consistency re-check: verify no edits happened in Notion while we fetched blocks and media.
    const secondRawPages = await client.queryDataSource(dataSourceId, {filterProperties});
    assertConsistentPass(firstPass, buildConsistencySignature(secondRawPages, presentOptional));

    const snapshot = path.join(stage, 'projects.json');
    writeJson(snapshot, normalized);
    const stagedManifest = path.join(stage, 'media-manifest.json');
    writeJson(stagedManifest, finalManifest);
    const stagedSite = path.join(stage, 'site');

    const built = buildSite({
      root,
      projects: normalized,
      assetsDir: stagedAssets,
      outputDir: stagedSite,
    });

    replacePaths([
      {source: stagedAssets, target: existingAssetsDir},
      {source: snapshot, target: projectsFile},
      {source: stagedManifest, target: manifestFile},
      {source: stagedSite, target: path.join(root, 'dist')},
    ]);

    return {...built, downloaded, reused, warnings};
  } finally {
    fs.rmSync(stage, {recursive: true, force: true});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = await syncNotion();
  for (const warning of result.warnings) console.warn(`Warning: ${warning}`);
  console.log(`Synced ${result.projects} visible projects from Notion: ${result.downloaded} images inspected, ${result.reused} reused. ${result.validation}`);
}
