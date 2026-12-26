import net from 'node:net';
import {MAX_IMAGE_BYTES} from './media.mjs';
import {validateLinkUrl} from './projects.mjs';

export const NOTION_API_BASE = 'https://api.notion.com/v1';
export const NOTION_VERSION = '2026-12-01';

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504, 529]);
const UUID_COMPACT_RE = /^[0-9a-f]{32}$/i;
const UUID_HYPHEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRUSTED_MEDIA_EXACT_HOSTS = new Set([
  'prod-files-secure.s3.us-west-2.amazonaws.com',
  'file.notion.so',
  'secure.notion-static.com',
]);
const TRUSTED_S3_PATH_PREFIXES = [
  '/secure.notion-static.com/',
  '/public.notion-static.com/',
];

export const REQUIRED_PROPERTIES = {
  Name: 'title',
  Status: 'select',
  Order: 'number',
  Slug: 'rich_text',
  URL: 'url',
};

export const OPTIONAL_PROPERTIES = {
  Summary: 'rich_text',
  Tags: 'multi_select',
  Cover: 'files',
  Format: 'select',
  Headline: 'rich_text',
  Kicker: 'rich_text',
  Action: 'rich_text',
  Destination: 'rich_text',
};

export function normalizeUuid(id) {
  if (typeof id !== 'string') return null;
  const trimmed = id.trim().toLowerCase();
  if (UUID_HYPHEN_RE.test(trimmed)) return trimmed;
  if (UUID_COMPACT_RE.test(trimmed)) {
    return `${trimmed.slice(0, 8)}-${trimmed.slice(8, 12)}-${trimmed.slice(12, 16)}-${trimmed.slice(16, 20)}-${trimmed.slice(20)}`;
  }
  return null;
}

export function isUuid(id) {
  return normalizeUuid(id) !== null;
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isPrivateOrBlockedHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const [a, b] = host.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ipVersion === 6) {
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80') || host.startsWith('::ffff:')) {
      return true;
    }
    return false;
  }
  return false;
}

function isTrustedNotionMediaLocation(parsed) {
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (TRUSTED_MEDIA_EXACT_HOSTS.has(host)) return true;
  if (host === 's3.us-west-2.amazonaws.com') {
    return TRUSTED_S3_PATH_PREFIXES.some(prefix => parsed.pathname.startsWith(prefix));
  }
  return false;
}

export function validateDownloadUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid media URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS media URL (${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refusing media URL with embedded credentials.');
  }
  if (isPrivateOrBlockedHost(parsed.hostname)) {
    throw new Error(`Refusing private or local media host: ${parsed.hostname}.`);
  }
  if (!isTrustedNotionMediaLocation(parsed)) {
    throw new Error(`Refusing untrusted media host (only Notion-hosted files are allowed): ${parsed.hostname}.`);
  }
  return parsed.href;
}

export async function downloadMediaBuffer(url, {
  fetchImpl = fetch,
  maxBytes = MAX_IMAGE_BYTES,
  maxRedirects = 3,
  timeoutMs = 30_000,
} = {}) {
  let current = validateDownloadUrl(url);
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    // Never forward Notion credentials to file storage hosts.
    const response = await fetchImpl(current, {
      method: 'GET',
      redirect: 'manual',
      headers: {'User-Agent': 'tim-portfolio-sync/1.0'},
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location');
      if (!location || hop === maxRedirects) {
        throw new Error(`Media download redirect failed (HTTP ${response.status}).`);
      }
      current = validateDownloadUrl(new URL(location, current).href);
      continue;
    }
    if (!response.ok) {
      throw new Error(`Media download failed (HTTP ${response.status}).`);
    }
    const contentLength = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new Error(`Media download exceeds maximum size of ${maxBytes} bytes.`);
    }
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel?.();
          throw new Error(`Media download exceeds maximum size of ${maxBytes} bytes.`);
        }
        chunks.push(Buffer.from(value));
      }
      if (total === 0) throw new Error('Media download returned empty content.');
      return Buffer.concat(chunks, total);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length === 0) throw new Error('Media download returned empty content.');
    if (buffer.length > maxBytes) {
      throw new Error(`Media download exceeds maximum size of ${maxBytes} bytes.`);
    }
    return buffer;
  }
  throw new Error('Media download exceeded redirect limit.');
}

export function createNotionClient({
  token,
  fetchImpl = fetch,
  sleep = defaultSleep,
  maxRetries = 3,
  timeoutMs = 30_000,
  baseUrl = NOTION_API_BASE,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('Missing NOTION_TOKEN.');
  }

  async function request(method, pathname, {query = null, body = null} = {}) {
    const url = new URL(baseUrl + pathname);
    if (query) {
      for (const [key, value] of query) {
        url.searchParams.append(key, value);
      }
    }
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const headers = {
        Authorization: `Bearer ${token.trim()}`,
        'Notion-Version': NOTION_VERSION,
      };
      if (body != null) headers['Content-Type'] = 'application/json';
      const response = await fetchImpl(url.href, {
        method,
        headers,
        body: body != null ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        return response.json();
      }
      if (RETRYABLE_STATUSES.has(response.status) && attempt < maxRetries) {
        const retryAfter = Number(response.headers?.get?.('retry-after'));
        const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 30_000)
          : 500 * (2 ** attempt);
        await sleep(delayMs);
        continue;
      }
      let detail = `HTTP ${response.status}`;
      try {
        const errorBody = await response.json();
        if (errorBody?.message) detail = `${detail}: ${errorBody.message}`;
      } catch {
        // Ignore non-JSON error bodies.
      }
      throw new Error(`Notion API request failed (${method} ${pathname}): ${detail}`);
    }
    throw new Error(`Notion API request exhausted retries (${method} ${pathname}).`);
  }

  function assertComplete(response, context) {
    if (response?.request_status?.type === 'incomplete') {
      throw new Error(`Notion returned an incomplete response for ${context}.`);
    }
    if (!Array.isArray(response?.results) || typeof response?.has_more !== 'boolean') {
      throw new Error(`Malformed Notion paginated response for ${context}.`);
    }
  }

  async function getDataSource(dataSourceId) {
    const normalized = normalizeUuid(dataSourceId);
    if (!normalized) throw new Error('Invalid NOTION_DATA_SOURCE_ID.');
    return request('GET', `/data_sources/${normalized}`);
  }

  async function queryDataSource(dataSourceId, {filterProperties = [], pageSize = 100} = {}) {
    const normalized = normalizeUuid(dataSourceId);
    if (!normalized) throw new Error('Invalid NOTION_DATA_SOURCE_ID.');
    const query = filterProperties.map(propId => ['filter_properties', propId]);
    const results = [];
    const seenCursors = new Set();
    let cursor = undefined;
    for (;;) {
      const payload = {page_size: pageSize};
      if (cursor) payload.start_cursor = cursor;
      const response = await request('POST', `/data_sources/${normalized}/query`, {query, body: payload});
      assertComplete(response, `data_source ${normalized}`);
      results.push(...response.results);
      if (!response.has_more) return results;
      if (!response.next_cursor || response.results.length === 0) {
        throw new Error(`Notion pagination stalled while querying data_source ${normalized}.`);
      }
      if (seenCursors.has(response.next_cursor)) {
        throw new Error(`Notion pagination cursor repeated while querying data_source ${normalized}.`);
      }
      seenCursors.add(response.next_cursor);
      cursor = response.next_cursor;
    }
  }

  async function getBlockChildren(blockId, {pageSize = 100} = {}) {
    const normalized = normalizeUuid(blockId);
    if (!normalized) throw new Error(`Invalid Notion block ID: ${blockId}`);
    const results = [];
    const seenCursors = new Set();
    let cursor = undefined;
    for (;;) {
      const query = [['page_size', String(pageSize)]];
      if (cursor) query.push(['start_cursor', cursor]);
      const response = await request('GET', `/blocks/${normalized}/children`, {query});
      assertComplete(response, `block ${normalized}`);
      results.push(...response.results);
      if (!response.has_more) return results;
      if (!response.next_cursor || response.results.length === 0) {
        throw new Error(`Notion pagination stalled while reading children of block ${normalized}.`);
      }
      if (seenCursors.has(response.next_cursor)) {
        throw new Error(`Notion pagination cursor repeated while reading children of block ${normalized}.`);
      }
      seenCursors.add(response.next_cursor);
      cursor = response.next_cursor;
    }
  }

  return {getDataSource, queryDataSource, getBlockChildren};
}

export function validateDataSourceSchema(dataSource) {
  const properties = dataSource?.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    throw new Error('Notion data source response is missing its properties schema.');
  }
  const filterProperties = [];
  const presentOptional = new Set();
  for (const [name, expectedType] of Object.entries(REQUIRED_PROPERTIES)) {
    const prop = properties[name];
    if (!prop) throw new Error(`Notion data source is missing required property "${name}".`);
    if (prop.type !== expectedType) {
      throw new Error(`Notion property "${name}" must have type "${expectedType}", found "${prop.type}".`);
    }
    if (typeof prop.id !== 'string' || !prop.id) {
      throw new Error(`Notion property "${name}" is missing its property ID.`);
    }
    filterProperties.push(prop.id);
  }
  for (const [name, expectedType] of Object.entries(OPTIONAL_PROPERTIES)) {
    const prop = properties[name];
    if (!prop) continue;
    if (prop.type !== expectedType) {
      throw new Error(`Notion optional property "${name}" must have type "${expectedType}", found "${prop.type}".`);
    }
    if (typeof prop.id === 'string' && prop.id) {
      filterProperties.push(prop.id);
      presentOptional.add(name);
    }
  }
  return {filterProperties, presentOptional};
}

export function plainTextOf(richText) {
  if (!Array.isArray(richText)) return '';
  return richText.map(item => item?.plain_text ?? item?.text?.content ?? '').join('');
}

export function extractRichText(richText, {warnings = [], context = ''} = {}) {
  if (!Array.isArray(richText)) return [];
  const spans = [];
  for (const item of richText) {
    const text = item?.plain_text ?? item?.text?.content ?? '';
    if (!text) continue;
    const span = {text};
    const ann = item?.annotations || {};
    if (ann.bold) span.bold = true;
    if (ann.italic) span.italic = true;
    if (ann.code) span.code = true;
    if (ann.strikethrough) span.strikethrough = true;
    const rawHref = item?.href ?? item?.text?.link?.url ?? null;
    if (rawHref) {
      const safe = validateLinkUrl(rawHref, {allowMailto: true});
      if (safe) {
        span.href = safe;
      } else {
        warnings.push(`${context}: dropped unsupported or unsafe link href.`);
      }
    }
    spans.push(span);
  }
  return spans;
}

export function extractPageMetadata(page, {presentOptional = new Set()} = {}) {
  const id = normalizeUuid(page?.id);
  if (!id) throw new Error('Notion page is missing a valid UUID.');
  const props = page?.properties || {};
  const title = plainTextOf(props.Name?.title).trim();
  const status = props.Status?.select?.name ?? '';
  const order = typeof props.Order?.number === 'number' ? props.Order.number : NaN;
  const slug = plainTextOf(props.Slug?.rich_text).trim();
  const url = typeof props.URL?.url === 'string' ? props.URL.url.trim() : '';
  const summary = plainTextOf(props.Summary?.rich_text).trim();
  const tags = Array.isArray(props.Tags?.multi_select)
    ? props.Tags.multi_select.map(option => String(option?.name ?? '').trim()).filter(Boolean)
    : [];
  const format = props.Format?.select?.name?.trim() || undefined;
  const headline = plainTextOf(props.Headline?.rich_text).trim() || undefined;
  const kicker = plainTextOf(props.Kicker?.rich_text).trim() || undefined;
  const action = plainTextOf(props.Action?.rich_text).trim() || undefined;
  const destination = plainTextOf(props.Destination?.rich_text).trim() || undefined;

  const hasCoverProperty = Object.prototype.hasOwnProperty.call(props, 'Cover');
  if (presentOptional.has('Cover') && !hasCoverProperty && !page?.in_trash && !page?.archived) {
    throw new Error(`Notion page "${title || id}" omitted expected Cover property; aborting to avoid dropping cover image.`);
  }
  if (hasCoverProperty && !page?.in_trash && !page?.archived) {
    if (!props.Cover || typeof props.Cover !== 'object' || !Array.isArray(props.Cover.files)) {
      throw new Error(`Notion page "${title || id}" has malformed Cover property.`);
    }
  }

  let coverUrl = null;
  let coverType = null;
  let coverName = null;
  const coverFiles = props.Cover?.files;
  if (Array.isArray(coverFiles) && coverFiles.length > 0) {
    const first = coverFiles[0];
    if (!page?.in_trash && !page?.archived && (!first || typeof first !== 'object' || (first.type !== 'file' && first.type !== 'external'))) {
      throw new Error(`Notion page "${title || id}" has malformed Cover file entry.`);
    }
    coverType = first?.type ?? null;
    coverName = typeof first?.name === 'string' ? first.name : null;
    if (first?.type === 'file') {
      coverUrl = first.file?.url ?? null;
    } else if (first?.type === 'external') {
      coverUrl = first.external?.url ?? null;
    }
  }

  return {
    id,
    inTrash: Boolean(page?.in_trash || page?.archived),
    lastEditedTime: typeof page?.last_edited_time === 'string' && page.last_edited_time.trim()
      ? page.last_edited_time.trim()
      : null,
    status,
    title,
    displayOrder: order,
    slug,
    url,
    summary,
    tags,
    format,
    headline,
    kicker,
    action,
    destination,
    hasCoverProperty,
    coverType,
    coverName,
    coverUrl,
  };
}

export async function fetchPageBodyAst(client, pageId, {
  projectTitle,
  resolveImage,
  warnings = [],
} = {}) {
  let imageCounter = 0;

  async function convertBlocks(blocks, {listDepth = 0, containerDepth = 0} = {}) {
    const ast = [];
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      if (!block || block.in_trash || block.archived) continue;
      const type = block.type;

      if (type === 'bulleted_list_item' || type === 'numbered_list_item') {
        const listType = type === 'bulleted_list_item' ? 'bulleted_list' : 'numbered_list';
        // Check depth BEFORE recursing so a skipped 3rd-level list never downloads orphan images.
        if (listDepth >= 2) {
          warnings.push(`${projectTitle}: skipped nested list deeper than 2 levels.`);
          while (index + 1 < blocks.length && blocks[index + 1]?.type === type) index += 1;
          continue;
        }
        const items = [];
        while (index < blocks.length && blocks[index]?.type === type) {
          const itemBlock = blocks[index];
          if (!itemBlock.in_trash && !itemBlock.archived) {
            const richText = extractRichText(itemBlock[type]?.rich_text, {warnings, context: `${projectTitle}/${type}`});
            const entry = {richText};
            if (itemBlock.has_children) {
              const childBlocks = await client.getBlockChildren(itemBlock.id);
              const converted = await convertBlocks(childBlocks, {listDepth: listDepth + 1, containerDepth});
              if (converted.length > 0) entry.children = converted;
            }
            if (entry.richText.length > 0 || entry.children?.length) items.push(entry);
          }
          index += 1;
        }
        index -= 1;
        if (items.length > 0) ast.push({type: listType, items});
        continue;
      }

      if (type === 'heading_1' || type === 'heading_2' || type === 'heading_3') {
        const richText = extractRichText(block[type]?.rich_text, {warnings, context: `${projectTitle}/${type}`});
        if (richText.length > 0) {
          ast.push({type: type === 'heading_3' ? 'heading_3' : 'heading_2', richText});
        }
        if (block.has_children) {
          const childBlocks = await client.getBlockChildren(block.id);
          ast.push(...await convertBlocks(childBlocks, {listDepth, containerDepth}));
        }
        continue;
      }

      if (type === 'paragraph') {
        const richText = extractRichText(block.paragraph?.rich_text, {warnings, context: `${projectTitle}/paragraph`});
        if (richText.length > 0) ast.push({type: 'paragraph', richText});
        if (block.has_children) {
          const childBlocks = await client.getBlockChildren(block.id);
          ast.push(...await convertBlocks(childBlocks, {listDepth, containerDepth}));
        }
        continue;
      }

      if (type === 'quote' || type === 'callout') {
        const data = block[type] || {};
        const richText = extractRichText(data.rich_text, {warnings, context: `${projectTitle}/${type}`});
        const node = {type, richText};
        if (type === 'callout' && data.icon?.type === 'emoji' && typeof data.icon.emoji === 'string') {
          node.icon = data.icon.emoji;
        }
        if (block.has_children) {
          if (containerDepth < 2) {
            const childBlocks = await client.getBlockChildren(block.id);
            const children = await convertBlocks(childBlocks, {listDepth, containerDepth: containerDepth + 1});
            if (children.length > 0) node.children = children;
          } else {
            warnings.push(`${projectTitle}: skipped ${type} children deeper than 2 levels.`);
          }
        }
        if (node.richText.length > 0 || node.children?.length) ast.push(node);
        continue;
      }

      if (type === 'code') {
        const text = plainTextOf(block.code?.rich_text);
        const caption = extractRichText(block.code?.caption, {warnings, context: `${projectTitle}/code`});
        const node = {type: 'code', text};
        if (typeof block.code?.language === 'string' && block.code.language && block.code.language !== 'plain text') {
          node.language = block.code.language;
        }
        if (caption.length > 0) node.caption = caption;
        ast.push(node);
        continue;
      }

      if (type === 'table') {
        const rowBlocks = block.has_children ? await client.getBlockChildren(block.id) : [];
        const rows = [];
        for (const rowBlock of rowBlocks) {
          if (rowBlock?.type !== 'table_row' || rowBlock.in_trash || rowBlock.archived) continue;
          const cells = Array.isArray(rowBlock.table_row?.cells) ? rowBlock.table_row.cells : [];
          rows.push(cells.map(cell => extractRichText(cell, {warnings, context: `${projectTitle}/table`})));
        }
        if (rows.length > 0) {
          ast.push({
            type: 'table',
            hasColumnHeader: Boolean(block.table?.has_column_header),
            hasRowHeader: Boolean(block.table?.has_row_header),
            rows,
          });
        }
        continue;
      }

      if (type === 'divider') {
        ast.push({type: 'divider'});
        continue;
      }

      if (type === 'image') {
        const imageData = block.image || {};
        if (imageData.type !== 'file') {
          throw new Error(`${projectTitle}: body image must be a Notion-hosted file (external images are not allowed).`);
        }
        const url = imageData.file?.url ?? null;
        if (!url) {
          throw new Error(`${projectTitle}: Notion-hosted body image is missing a download URL.`);
        }
        imageCounter += 1;
        const caption = extractRichText(imageData.caption, {warnings, context: `${projectTitle}/image`});
        const captionText = plainTextOf(imageData.caption).trim();
        const alt = captionText || `${projectTitle}正文配图 ${imageCounter}`;
        const media = await resolveImage(url, {alt, index: imageCounter});
        const node = {
          type: 'image',
          file: media.file,
          width: media.width,
          height: media.height,
          alt,
        };
        if (caption.length > 0) node.caption = caption;
        if (media.thumbnail) {
          node.thumbnail = media.thumbnail;
          node.thumbnailWidth = media.thumbnailWidth;
          node.thumbnailHeight = media.thumbnailHeight;
        }
        ast.push(node);
        continue;
      }

      if (type === 'bookmark') {
        const safeHref = validateLinkUrl(block.bookmark?.url, {allowMailto: false});
        if (!safeHref) {
          warnings.push(`${projectTitle}: skipped bookmark with unsupported URL.`);
          continue;
        }
        const captionText = plainTextOf(block.bookmark?.caption).trim();
        ast.push({
          type: 'paragraph',
          richText: [{text: captionText || safeHref, href: safeHref}],
        });
        continue;
      }

      warnings.push(`${projectTitle}: skipped unsupported Notion block type "${type}".`);
    }
    return ast;
  }

  const rootBlocks = await client.getBlockChildren(pageId);
  return convertBlocks(rootBlocks);
}
