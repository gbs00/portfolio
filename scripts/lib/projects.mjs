const SAFE_IMAGE_FILENAME_RE = /^[a-z0-9][a-z0-9._-]*\.(png|jpe?g|gif|webp)$/i;
const ALLOWED_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const ALLOWED_WEB_PROTOCOLS = new Set(['http:', 'https:']);

function requireText(value, field, project) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${project}: ${field} must be a non-empty string.`);
  }
}

export function isSafeImageFilename(name) {
  return typeof name === 'string' && SAFE_IMAGE_FILENAME_RE.test(name) && !name.includes('..');
}

function validateImageAsset(owner, field, label) {
  const name = owner[field];
  if (name == null) return;
  if (!isSafeImageFilename(name)) {
    throw new Error(`${label}: invalid ${field} filename.`);
  }
}

function requireDimensions(owner, width, height, label) {
  for (const field of [width, height]) {
    if (!Number.isInteger(owner[field]) || owner[field] <= 0) {
      throw new Error(`${label}: ${field} must be a positive integer.`);
    }
  }
}

export function validateLinkUrl(href, {allowMailto = true} = {}) {
  if (typeof href !== 'string' || !href.trim()) return null;
  let parsed;
  try {
    parsed = new URL(href);
  } catch {
    return null;
  }
  const allowed = allowMailto ? ALLOWED_LINK_PROTOCOLS : ALLOWED_WEB_PROTOCOLS;
  if (!allowed.has(parsed.protocol)) return null;
  if (parsed.username || parsed.password) return null;
  return parsed.href;
}

function validateRichText(spans, label, field = 'richText') {
  if (!Array.isArray(spans)) throw new Error(`${label}: ${field} must be an array.`);
  for (const span of spans) {
    if (!span || typeof span !== 'object' || Array.isArray(span)) {
      throw new Error(`${label}: ${field} items must be objects.`);
    }
    if (typeof span.text !== 'string') {
      throw new Error(`${label}: ${field} text must be a string.`);
    }
    for (const flag of ['bold', 'italic', 'code', 'strikethrough']) {
      if (span[flag] != null && typeof span[flag] !== 'boolean') {
        throw new Error(`${label}: ${field} ${flag} must be a boolean.`);
      }
    }
    if (span.href != null) {
      if (validateLinkUrl(span.href, {allowMailto: true}) == null) {
        throw new Error(`${label}: invalid ${field} href URL.`);
      }
    }
  }
}

function validateListBlock(block, label, {listDepth, containerDepth}) {
  if (listDepth > 2) throw new Error(`${label}: list nesting depth exceeds maximum of 2.`);
  if (!Array.isArray(block.items)) throw new Error(`${label}: ${block.type} items must be an array.`);
  for (const item of block.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${label}: ${block.type} items must be objects.`);
    }
    validateRichText(item.richText, label, `${block.type}.richText`);
    if (item.children != null) {
      if (!Array.isArray(item.children)) {
        throw new Error(`${label}: ${block.type} children must be an array.`);
      }
      for (const child of item.children) {
        validateBodyBlock(child, label, {listDepth, containerDepth});
      }
    }
  }
}

function validateBodyBlock(block, label, {listDepth = 0, containerDepth = 0} = {}) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    throw new Error(`${label}: body block must be an object.`);
  }
  switch (block.type) {
    case 'heading_2':
    case 'heading_3':
    case 'paragraph':
      validateRichText(block.richText, label, `${block.type}.richText`);
      return;
    case 'quote':
      validateRichText(block.richText, label, 'quote.richText');
      if (block.children != null) {
        if (containerDepth >= 2) throw new Error(`${label}: quote children nesting depth exceeded.`);
        validateBody(block.children, label, {listDepth, containerDepth: containerDepth + 1});
      }
      return;
    case 'callout':
      if (block.icon != null && typeof block.icon !== 'string') {
        throw new Error(`${label}: callout icon must be a string.`);
      }
      validateRichText(block.richText, label, 'callout.richText');
      if (block.children != null) {
        if (containerDepth >= 2) throw new Error(`${label}: callout children nesting depth exceeded.`);
        validateBody(block.children, label, {listDepth, containerDepth: containerDepth + 1});
      }
      return;
    case 'bulleted_list':
    case 'numbered_list':
      validateListBlock(block, label, {listDepth: listDepth + 1, containerDepth});
      return;
    case 'code':
      if (typeof block.text !== 'string') throw new Error(`${label}: code text must be a string.`);
      if (block.language != null && typeof block.language !== 'string') {
        throw new Error(`${label}: code language must be a string.`);
      }
      if (block.caption != null) validateRichText(block.caption, label, 'code.caption');
      return;
    case 'table':
      if (typeof block.hasColumnHeader !== 'boolean' || typeof block.hasRowHeader !== 'boolean') {
        throw new Error(`${label}: table header flags must be booleans.`);
      }
      if (!Array.isArray(block.rows)) throw new Error(`${label}: table rows must be an array.`);
      for (const row of block.rows) {
        if (!Array.isArray(row)) throw new Error(`${label}: table row must be an array of cells.`);
        for (const cell of row) validateRichText(cell, label, 'table.cell');
      }
      return;
    case 'divider':
      return;
    case 'image':
      requireText(block.file, 'body image file', label);
      validateImageAsset(block, 'file', label);
      requireDimensions(block, 'width', 'height', label);
      requireText(block.alt, 'body image alt', label);
      if (block.caption != null) validateRichText(block.caption, label, 'image.caption');
      if (block.thumbnail != null) {
        validateImageAsset(block, 'thumbnail', label);
        requireDimensions(block, 'thumbnailWidth', 'thumbnailHeight', label);
      }
      return;
    default:
      throw new Error(`${label}: unsupported body block type "${block.type}".`);
  }
}

export function validateBody(body, label = 'Project', depth = {listDepth: 0, containerDepth: 0}) {
  if (!Array.isArray(body)) throw new Error(`${label}: body must be an array.`);
  for (const block of body) validateBodyBlock(block, label, depth);
}

export function collectBodyImages(blocks, result = []) {
  if (!Array.isArray(blocks)) return result;
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'image') result.push(block);
    if (Array.isArray(block.children)) collectBodyImages(block.children, result);
    if (Array.isArray(block.items)) {
      for (const item of block.items) {
        if (Array.isArray(item?.children)) collectBodyImages(item.children, result);
      }
    }
  }
  return result;
}

export function collectProjectAssets(projects) {
  const assets = new Set();
  for (const project of projects) {
    if (project.image) assets.add(project.image);
    if (project.thumbnail) assets.add(project.thumbnail);
    for (const block of collectBodyImages(project.body)) {
      if (block.file) assets.add(block.file);
      if (block.thumbnail) assets.add(block.thumbnail);
    }
  }
  return assets;
}

export function normalizeProjects(records) {
  if (!Array.isArray(records)) throw new Error('Projects must be an array.');
  const projects = records.filter(project => project?.visible === true);
  const ids = new Set();
  const slugs = new Set();
  const orders = new Set();

  for (const project of projects) {
    const label = project.title || project.id || 'Visible project';
    for (const field of ['id', 'slug', 'title']) requireText(project[field], field, label);
    if (!/^[a-z0-9-]+$/.test(project.slug)) throw new Error(`${label}: invalid project slug.`);
    if (!Number.isFinite(project.displayOrder)) throw new Error(`${label}: displayOrder must be a finite number.`);
    for (const [field, seen] of [['id', ids], ['slug', slugs], ['displayOrder', orders]]) {
      if (seen.has(project[field])) throw new Error(`Duplicate project ${field}: ${project[field]}.`);
      seen.add(project[field]);
    }

    if (validateLinkUrl(project.url, {allowMailto: false}) == null) {
      throw new Error(`${label}: project URL must be a valid HTTP or HTTPS URL without credentials.`);
    }
    if (typeof project.summary !== 'string') throw new Error(`${label}: summary must be a string.`);
    for (const field of ['sourceSummary', 'imageAlt', 'kicker', 'headline', 'format', 'destination', 'action']) {
      if (project[field] != null && typeof project[field] !== 'string') {
        throw new Error(`${label}: ${field} must be a string.`);
      }
    }
    if (!Array.isArray(project.tags) || project.tags.some(tag => typeof tag !== 'string')) {
      throw new Error(`${label}: tags must be an array of strings.`);
    }
    validateImageAsset(project, 'image', label);
    validateImageAsset(project, 'thumbnail', label);
    if (project.image != null) requireDimensions(project, 'width', 'height', label);
    if (project.thumbnail != null) {
      if (project.image == null) throw new Error(`${label}: thumbnail requires an image.`);
      requireDimensions(project, 'thumbnailWidth', 'thumbnailHeight', label);
    }
    if (project.body != null) validateBody(project.body, label);
  }

  return projects.sort((a, b) => a.displayOrder - b.displayOrder);
}

export function normalizeAnalytics(config, measurementIdOverride) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Analytics configuration must be an object.');
  }
  const configuredId = measurementIdOverride ?? config.measurementId;
  if (typeof configuredId !== 'string') throw new Error('GA4 measurement ID must be a string.');
  const measurementId = configuredId.trim();
  if (measurementId && !/^G-[A-Z0-9]+$/.test(measurementId)) throw new Error('Invalid GA4 measurement ID.');

  let siteUrl;
  try {
    if (typeof config.siteUrl !== 'string') throw new Error();
    siteUrl = new URL(config.siteUrl);
  } catch {
    throw new Error('Invalid analytics siteUrl.');
  }
  if (siteUrl.protocol !== 'https:' || siteUrl.username || siteUrl.password || /[?#]/.test(siteUrl.href) || !siteUrl.pathname.endsWith('/')) {
    throw new Error('Analytics siteUrl must use HTTPS, end with a slash, and have no credentials, query or fragment.');
  }
  return {measurementId, siteUrl: siteUrl.href};
}
