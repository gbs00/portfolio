import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {buildSite, projectRoot} from '../scripts/build.mjs';
import {syncNotion} from '../scripts/sync-notion.mjs';
import {NOTION_VERSION, createNotionClient, downloadMediaBuffer, validateDownloadUrl} from '../scripts/lib/notion.mjs';
import {MAX_IMAGE_BYTES, inspectImage, processImage} from '../scripts/lib/media.mjs';

const writeJson = (filename, value) => fs.writeFileSync(filename, JSON.stringify(value, null, 2) + '\n');
const readJson = filename => JSON.parse(fs.readFileSync(filename, 'utf8'));

const DATA_SOURCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const UUIDS = [
  '11111111-1111-1111-1111-111111111111',
  '22222222-2222-2222-2222-222222222222',
  '33333333-3333-3333-3333-333333333333',
  '44444444-4444-4444-4444-444444444444',
  '55555555-5555-5555-5555-555555555555',
  '66666666-6666-6666-6666-666666666666',
];
const NEW_UUID = '77777777-7777-7777-7777-777777777777';

// Generate self-contained synthetic image fixtures so tests never depend on live public/assets/.
function generateSyntheticImages() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-synth-'));
  try {
    execFileSync('python3', ['-c', `
import os
from pathlib import Path
from PIL import Image
root = Path(${JSON.stringify(tmp)})
Image.new('RGB', (918, 419), (32, 54, 68)).save(root / 'small1.png', format='PNG')
Image.new('RGB', (1280, 800), (68, 96, 84)).save(root / 'small2.png', format='PNG')
# Deterministic >150KB noisy PNG for preview generation tests (still < 5MB)
import random
rng = random.Random(42)
pixels = bytes(rng.getrandbits(8) for _ in range(1400 * 900 * 3))
Image.frombytes('RGB', (1400, 900), pixels).save(root / 'large.png', format='PNG')
`]);
    return {
      small1: fs.readFileSync(path.join(tmp, 'small1.png')),
      small2: fs.readFileSync(path.join(tmp, 'small2.png')),
      large: fs.readFileSync(path.join(tmp, 'large.png')),
    };
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
}

const SYNTH = generateSyntheticImages();

function fileHashes(directory) {
  const files = {};
  if (!fs.existsSync(directory)) return files;
  function visit(current) {
    for (const entry of fs.readdirSync(current, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      const filename = path.join(current, entry.name);
      if (entry.isDirectory()) visit(filename);
      else files[path.relative(directory, filename)] = createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
    }
  }
  visit(directory);
  return files;
}

function publishedState(root) {
  return {
    projects: fs.existsSync(path.join(root, 'data/projects.json')) ? readJson(path.join(root, 'data/projects.json')) : null,
    manifest: fs.existsSync(path.join(root, 'data/media-manifest.json')) ? readJson(path.join(root, 'data/media-manifest.json')) : null,
    assets: fileHashes(path.join(root, 'public/assets')),
    dist: fileHashes(path.join(root, 'dist')),
  };
}

function createWorkspace(t, records, {extraAssets = {}} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-notion-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  for (const dir of ['data', 'src', 'public/assets']) fs.mkdirSync(path.join(root, dir), {recursive: true});
  for (const name of ['styles.css', 'analytics.js']) {
    fs.copyFileSync(path.join(projectRoot, 'src', name), path.join(root, 'src', name));
  }
  writeJson(path.join(root, 'data/analytics.json'), {measurementId: 'G-TEST123', siteUrl: 'https://example.com/portfolio/'});
  for (const record of records) {
    if (record.image) fs.writeFileSync(path.join(root, 'public/assets', record.image), SYNTH.small1);
  }
  for (const [name, buf] of Object.entries(extraAssets)) {
    fs.writeFileSync(path.join(root, 'public/assets', name), buf);
  }
  writeJson(path.join(root, 'data/projects.json'), records);
  buildSite({root});
  return root;
}

function defaultSchema(overrides = {}) {
  return {
    id: DATA_SOURCE_ID,
    properties: {
      Name: {id: 'title', type: 'title'},
      Status: {id: 'prop_status', type: 'select'},
      Order: {id: 'prop_order', type: 'number'},
      Slug: {id: 'prop_slug', type: 'rich_text'},
      URL: {id: 'prop_url', type: 'url'},
      Summary: {id: 'prop_summary', type: 'rich_text'},
      Tags: {id: 'prop_tags', type: 'multi_select'},
      Cover: {id: 'prop_cover', type: 'files'},
      Format: {id: 'prop_format', type: 'select'},
      Headline: {id: 'prop_headline', type: 'rich_text'},
      Kicker: {id: 'prop_kicker', type: 'rich_text'},
      Action: {id: 'prop_action', type: 'rich_text'},
      Destination: {id: 'prop_destination', type: 'rich_text'},
      ...overrides,
    },
  };
}

const rt = (text, extra = {}) => [{plain_text: text, annotations: extra.annotations || {}, href: extra.href ?? null}];

function notionPage({
  id,
  title,
  status = 'Published',
  order = 10,
  slug,
  url = 'https://example.com/item',
  summary = '作品简介',
  tags = ['工具'],
  coverUrl = null,
  coverType = 'file',
  omitCoverProp = false,
  format = '网页应用',
  headline = '一句话副标题',
  kicker = 'PROJECT',
  action = '查看作品',
  destination = 'Example',
  lastEdited = '2026-12-26T00:00:00.000Z',
  inTrash = false,
}) {
  const properties = {
    Name: {type: 'title', title: title ? rt(title) : []},
    Status: {type: 'select', select: status ? {name: status} : null},
    Order: {type: 'number', number: order},
    Slug: {type: 'rich_text', rich_text: slug ? rt(slug) : []},
    URL: {type: 'url', url},
    Summary: {type: 'rich_text', rich_text: summary ? rt(summary) : []},
    Tags: {type: 'multi_select', multi_select: tags.map(name => ({name}))},
    Format: {type: 'select', select: format ? {name: format} : null},
    Headline: {type: 'rich_text', rich_text: headline ? rt(headline) : []},
    Kicker: {type: 'rich_text', rich_text: kicker ? rt(kicker) : []},
    Action: {type: 'rich_text', rich_text: action ? rt(action) : []},
    Destination: {type: 'rich_text', rich_text: destination ? rt(destination) : []},
  };
  if (!omitCoverProp) {
    properties.Cover = {
      type: 'files',
      files: coverUrl ? [{type: coverType, [coverType]: {url: coverUrl}}] : [],
    };
  }
  return {
    id,
    in_trash: inTrash,
    last_edited_time: lastEdited,
    properties,
  };
}

function jsonResponse(data, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    async json() { return data; },
  };
}

function binaryResponse(buffer, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({'content-length': String(buffer.length), ...headers}),
    async arrayBuffer() { return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength); },
  };
}

function createMockNotion({
  schema = defaultSchema(),
  queryPages = [],
  secondPassPages = null,
  blocks = {},
  media = {},
  rateLimitOnce = false,
  incompleteQuery = false,
} = {}) {
  let queryPass = 0;
  let rateLimited = false;
  const requests = [];

  async function fetchImpl(rawUrl, init = {}) {
    const url = new URL(rawUrl);
    requests.push({url: url.href, method: init.method || 'GET', headers: init.headers || {}});

    if (url.origin === 'https://api.notion.com') {
      assert.equal(init.headers['Notion-Version'], NOTION_VERSION);
      assert.equal(init.headers.Authorization, 'Bearer test-notion-token');

      if (rateLimitOnce && !rateLimited) {
        rateLimited = true;
        return jsonResponse({message: 'rate limited'}, 429, {'retry-after': '1'});
      }

      if (url.pathname === `/v1/data_sources/${DATA_SOURCE_ID}`) {
        return jsonResponse(schema);
      }

      if (url.pathname === `/v1/data_sources/${DATA_SOURCE_ID}/query`) {
        assert.ok(url.searchParams.getAll('filter_properties').includes('prop_status'));
        const body = JSON.parse(init.body || '{}');
        const cursorIndex = body.start_cursor ? Number(body.start_cursor) : 0;
        if (cursorIndex === 0) queryPass += 1;
        const activePages = (queryPass >= 2 && secondPassPages) ? secondPassPages : queryPages;
        const pageChunks = Array.isArray(activePages[0]) ? activePages : [activePages];
        const results = pageChunks[cursorIndex] || [];
        const hasMore = cursorIndex + 1 < pageChunks.length;
        return jsonResponse({
          results,
          has_more: hasMore,
          next_cursor: hasMore ? String(cursorIndex + 1) : null,
          ...(incompleteQuery ? {request_status: {type: 'incomplete'}} : {}),
        });
      }

      const blockMatch = url.pathname.match(/^\/v1\/blocks\/([^/]+)\/children$/);
      if (blockMatch) {
        const blockId = blockMatch[1];
        const cursorIndex = url.searchParams.get('start_cursor') ? Number(url.searchParams.get('start_cursor')) : 0;
        const entry = blocks[blockId] || [];
        const chunks = Array.isArray(entry[0]) ? entry : [entry];
        const results = chunks[cursorIndex] || [];
        const hasMore = cursorIndex + 1 < chunks.length;
        return jsonResponse({
          results,
          has_more: hasMore,
          next_cursor: hasMore ? String(cursorIndex + 1) : null,
        });
      }
      return jsonResponse({message: 'not found'}, 404);
    }

    // Media download must NEVER carry Notion Authorization headers.
    assert.equal(init.headers?.Authorization, undefined);
    assert.equal(init.headers?.['Notion-Version'], undefined);
    const buffer = media[rawUrl];
    if (!buffer) return binaryResponse(Buffer.alloc(0), 404);
    return binaryResponse(buffer);
  }

  return {fetchImpl, requests};
}

test('first-time migration with all 6 legacy Feishu records in Draft upgrades IDs to UUIDs and freezes content', async t => {
  const slugs = ['token-bi', 'what-to-eat', 'skills-manager', 'sidenote', 'blog', 'weekly'];
  const legacyRecords = slugs.map((slug, index) => ({
    id: `recLegacy0000${index + 1}`,
    slug,
    title: `旧标题 ${index + 1}`,
    visible: true,
    displayOrder: index + 1,
    summary: `旧摘要 ${index + 1}`,
    url: `https://example.com/${slug}`,
    tags: ['旧标签'],
    image: `${slug}.png`,
    imageAlt: `旧图 ${index + 1}`,
    width: 918,
    height: 419,
    body: [{type: 'paragraph', richText: [{text: `冻结正文 ${index + 1}`}]}],
  }));
  const root = createWorkspace(t, legacyRecords);

  const pages = slugs.map((slug, index) => notionPage({
    id: UUIDS[index],
    title: `草稿修改中的标题 ${index + 1}`,
    status: 'Draft',
    order: 999 - index,
    slug,
    summary: '不应混入的草稿摘要',
  }));
  const mock = createMockNotion({queryPages: [pages.slice(0, 3), pages.slice(3)], rateLimitOnce: true});
  const sleepCalls = [];
  const result = await syncNotion({
    root,
    config: {token: 'test-notion-token', dataSourceId: DATA_SOURCE_ID},
    fetchImpl: mock.fetchImpl,
    sleep: async ms => { sleepCalls.push(ms); },
  });

  assert.equal(result.projects, 6);
  assert.equal(sleepCalls.length, 1);
  const updated = readJson(path.join(root, 'data/projects.json'));
  assert.deepEqual(updated.map(p => p.id), UUIDS);
  assert.deepEqual(updated.map(p => p.title), slugs.map((_, i) => `旧标题 ${i + 1}`));
  assert.deepEqual(updated.map(p => p.displayOrder), [1, 2, 3, 4, 5, 6]);
  // Baseline manifest is populated, sorted cleanly, and marked sanitized=false so re-publishing re-sanitizes.
  const manifest = readJson(path.join(root, 'data/media-manifest.json'));
  assert.deepEqual(Object.keys(manifest.files), [...Object.keys(manifest.files)].sort());
  assert.equal(manifest.files['token-bi.png'].sanitized, false);
});

test('legacy frozen preview collision with new Published slug is blocked; legacy baseline does not bypass sanitization; 3rd-level list image does not leave orphan', async t => {
  const jpgBuf = (() => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-jpg2-'));
    try {
      execFileSync('python3', ['-c', `from PIL import Image; Image.new('RGB',(400,200),(20,40,60)).save(${JSON.stringify(path.join(d, 'p.jpg'))},format='JPEG')`]);
      return fs.readFileSync(path.join(d, 'p.jpg'));
    } finally {
      fs.rmSync(d, {recursive: true, force: true});
    }
  })();
  const root = createWorkspace(t, [{
    id: 'recLegacy00001',
    slug: 'what-to-eat',
    title: '吃点啥',
    visible: true,
    displayOrder: 10,
    summary: '旧摘要',
    url: 'https://example.com/eat',
    tags: ['AI'],
    image: 'what-to-eat.png',
    width: 918,
    height: 419,
    thumbnail: 'what-to-eat-preview.jpg',
    thumbnailWidth: 400,
    thumbnailHeight: 200,
    body: [],
  }], {extraAssets: {'what-to-eat-preview.jpg': jpgBuf}});
  const config = {token: 'test-notion-token', dataSourceId: DATA_SOURCE_ID};
  const collideUrl = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/new.jpg';

  // 1) New published slug "what-to-eat-preview" with JPEG cover collides with legacy frozen thumbnail -> must abort!
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [
          notionPage({id: UUIDS[0], title: '吃点啥', status: 'Draft', slug: 'what-to-eat', order: 10}),
          notionPage({id: UUIDS[1], title: '冲突作品', status: 'Published', slug: 'what-to-eat-preview', order: 20, coverUrl: collideUrl}),
        ],
        media: {[collideUrl]: jpgBuf},
      }).fetchImpl,
    }),
    /Asset filename collision/,
  );

  // 2) Legacy Draft freezes with sanitized=false, then re-publishing identical bytes with metadata MUST sanitize (no cache bypass)!
  const dirtyPng = (() => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-dirty-'));
    try {
      execFileSync('python3', ['-c', `
from PIL import Image
from PIL.PngImagePlugin import PngInfo
info = PngInfo()
info.add_text('Comment', 'LegacyDirtyMarker')
Image.new('RGB', (400, 200), (10, 80, 120)).save(${JSON.stringify(path.join(d, 'dirty.png'))}, format='PNG', pnginfo=info)
`]);
      return fs.readFileSync(path.join(d, 'dirty.png'));
    } finally {
      fs.rmSync(d, {recursive: true, force: true});
    }
  })();
  fs.writeFileSync(path.join(root, 'public/assets/what-to-eat.png'), dirtyPng);
  const draftRes = await syncNotion({
    root, config,
    fetchImpl: createMockNotion({
      queryPages: [notionPage({id: UUIDS[0], title: '吃点啥', status: 'Draft', slug: 'what-to-eat', order: 10})],
    }).fetchImpl,
  });
  assert.equal(draftRes.projects, 1);
  assert.equal(readJson(path.join(root, 'data/media-manifest.json')).files['what-to-eat.png'].sanitized, false);

  // Re-publish with the exact same dirty PNG bytes + 3rd-level nested list containing an image.
  const sameDirtyUrl = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/same-dirty.png';
  const l1 = '88888888-8888-8888-8888-888888888801';
  const l2 = '88888888-8888-8888-8888-888888888802';
  const l3 = '88888888-8888-8888-8888-888888888803';
  const res = await syncNotion({
    root, config,
    fetchImpl: createMockNotion({
      queryPages: [notionPage({id: UUIDS[0], title: '吃点啥', status: 'Published', slug: 'what-to-eat', order: 10, coverUrl: sameDirtyUrl})],
      media: {[sameDirtyUrl]: dirtyPng},
      blocks: {
        [UUIDS[0]]: [{id: l1, type: 'bulleted_list_item', has_children: true, bulleted_list_item: {rich_text: rt('L1')}}],
        [l1]: [{id: l2, type: 'bulleted_list_item', has_children: true, bulleted_list_item: {rich_text: rt('L2')}}],
        [l2]: [{id: l3, type: 'bulleted_list_item', has_children: true, bulleted_list_item: {rich_text: rt('L3')}}],
        [l3]: [{id: 'img-l3', type: 'image', image: {type: 'file', file: {url: 'https://prod-files-secure.s3.us-west-2.amazonaws.com/never-fetched.png'}}}],
      },
    }).fetchImpl,
  });
  assert.equal(res.projects, 1);
  assert.equal(res.reused, 0);
  assert.equal(res.downloaded, 1);
  assert.equal(readJson(path.join(root, 'data/media-manifest.json')).files['what-to-eat.png'].sanitized, true);
  assert.equal(fs.readFileSync(path.join(root, 'public/assets/what-to-eat.png')).includes(Buffer.from('LegacyDirtyMarker')), false);
  assert.ok(res.warnings.some(w => w.includes('deeper than 2 levels')));
});

test('Draft freezes prior version; nested list/paragraph children & images preserved; Archived cleans up; reordered Notion query produces identical manifest', async t => {
  const existing = [
    {
      id: UUIDS[0], slug: 'alpha', title: 'Alpha 旧版', visible: true, displayOrder: 10,
      summary: 'Alpha 摘要', url: 'https://example.com/alpha', tags: ['AI'],
      image: 'alpha.png', imageAlt: 'Alpha预览', width: 918, height: 419,
      body: [{type: 'paragraph', richText: [{text: 'Alpha 冻结正文'}]}],
    },
    {
      id: UUIDS[1], slug: 'beta', title: 'Beta 旧版', visible: true, displayOrder: 20,
      summary: 'Beta 摘要', url: 'https://example.com/beta', tags: ['工具'],
      image: 'beta.png', imageAlt: 'Beta预览', width: 918, height: 419,
      body: [{type: 'paragraph', richText: [{text: 'Beta 旧正文'}]}],
    },
    {
      id: UUIDS[2], slug: 'gamma', title: 'Gamma 待下架', visible: true, displayOrder: 30,
      summary: 'Gamma 摘要', url: 'https://example.com/gamma', tags: ['文字'],
      image: 'gamma.png', imageAlt: 'Gamma预览', width: 918, height: 419,
      body: [],
    },
  ];
  const root = createWorkspace(t, existing);

  const coverUrl = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/cover.png?X-Amz-Signature=sig1&X-Amz-Credential=cred';
  const bodyImgUrl = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/body.png?X-Amz-Signature=sig2';
  const listItemId = '88888888-8888-8888-8888-888888888888';
  const paraId = '88888888-8888-8888-8888-888888888889';
  const tableId = '99999999-9999-9999-9999-999999999999';

  const pages = [
    notionPage({id: UUIDS[0], title: 'Alpha 草稿', status: 'Draft', order: 99, slug: 'alpha-renamed', summary: '不该出现'}),
    notionPage({id: UUIDS[1], title: 'Beta 新版', status: 'Published', order: 5, slug: 'beta', summary: 'Beta 更新摘要', coverUrl}),
    notionPage({id: UUIDS[2], title: 'Gamma', status: 'Archived', order: 30, slug: 'gamma'}),
    notionPage({id: NEW_UUID, title: '', status: 'Draft', order: null, slug: '', url: null}),
  ];
  const blocks = {
    [UUIDS[1]]: [
      {id: 'b1', type: 'heading_1', heading_1: {rich_text: rt('核心设计')}},
      {id: paraId, type: 'paragraph', has_children: true, paragraph: {rich_text: rt('一段介绍', {href: 'unsupported:SECRET_LINK'})}},
      {id: listItemId, type: 'bulleted_list_item', has_children: true, bulleted_list_item: {rich_text: rt('外层列表')}},
      {id: tableId, type: 'table', has_children: true, table: {has_column_header: true, has_row_header: false}},
      {id: 'b5', type: 'bookmark', bookmark: {url: 'https://example.com/ref', caption: rt('参考文档')}},
      {id: 'b7', type: 'video', video: {type: 'external', external: {url: 'https://example.com/v.mp4'}}},
    ],
    [paraId]: [
      {id: 'p-child', type: 'paragraph', paragraph: {rich_text: rt('段落子块保留')}},
    ],
    [listItemId]: [
      {id: 'b3-1', type: 'numbered_list_item', numbered_list_item: {rich_text: rt('嵌套子项')}},
      {id: 'b3-img', type: 'image', image: {type: 'file', file: {url: bodyImgUrl}, caption: rt('列表内实拍图')}},
    ],
    [tableId]: [
      {id: 't1', type: 'table_row', table_row: {cells: [rt('列A'), rt('列B')]}},
      {id: 't2', type: 'table_row', table_row: {cells: [rt('值1'), rt('值2')]}},
    ],
  };

  const result = await syncNotion({
    root,
    config: {token: 'test-notion-token', dataSourceId: DATA_SOURCE_ID},
    fetchImpl: createMockNotion({queryPages: pages, blocks, media: {[coverUrl]: SYNTH.small1, [bodyImgUrl]: SYNTH.small2}}).fetchImpl,
  });

  assert.equal(result.projects, 2);
  // Unsupported href warning must NOT leak raw href fragment.
  assert.equal(result.warnings.some(w => w.includes('SECRET_LINK')), false);
  const synced = readJson(path.join(root, 'data/projects.json'));
  assert.deepEqual(synced.map(p => p.slug), ['beta', 'alpha']);
  assert.equal(synced[0].body[2].richText[0].text, '段落子块保留');
  // Image inside list item is preserved and rendered in HTML!
  const betaHtml = fs.readFileSync(path.join(root, 'dist/projects/beta/index.html'), 'utf8');
  assert.match(betaHtml, /列表内实拍图/);
  assert.equal(fs.existsSync(path.join(root, 'public/assets/gamma.png')), false);

  // Re-run with REVERSED page order + DIFFERENT S3 signatures -> identical manifest bytes and full reuse!
  const firstManifestRaw = fs.readFileSync(path.join(root, 'data/media-manifest.json'), 'utf8');
  const coverUrl2 = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/cover.png?X-Amz-Signature=sig999';
  const bodyImgUrl2 = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/body.png?X-Amz-Signature=sig888';
  const pagesReversed = [
    notionPage({id: UUIDS[2], title: 'Gamma', status: 'Archived', order: 30, slug: 'gamma'}),
    notionPage({id: UUIDS[1], title: 'Beta 新版', status: 'Published', order: 5, slug: 'beta', summary: 'Beta 更新摘要', coverUrl: coverUrl2}),
    notionPage({id: UUIDS[0], title: 'Alpha 草稿', status: 'Draft', order: 99, slug: 'alpha-renamed'}),
  ];
  const blocks2 = structuredClone(blocks);
  blocks2[listItemId][1].image.file.url = bodyImgUrl2;
  const second = await syncNotion({
    root,
    config: {token: 'test-notion-token', dataSourceId: DATA_SOURCE_ID},
    fetchImpl: createMockNotion({queryPages: pagesReversed, blocks: blocks2, media: {[coverUrl2]: SYNTH.small1, [bodyImgUrl2]: SYNTH.small2}}).fetchImpl,
  });
  assert.equal(second.reused, 2);
  assert.equal(fs.readFileSync(path.join(root, 'data/media-manifest.json'), 'utf8'), firstManifestRaw);
});

test('prevents slug vs preview filename collision (foo vs foo-preview)', async t => {
  const root = createWorkspace(t, [
    {id: UUIDS[0], slug: 'foo', title: 'Foo', visible: true, displayOrder: 10, summary: 'F', url: 'https://example.com/foo', tags: [], image: null, body: []},
    {id: UUIDS[1], slug: 'foo-preview', title: 'Foo Preview', visible: true, displayOrder: 20, summary: 'FP', url: 'https://example.com/fp', tags: [], image: null, body: []},
  ]);
  const u1 = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/foo.png';
  const u2 = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/fp.jpg';
  const jpgBuf = (() => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-jpg-'));
    try {
      execFileSync('python3', ['-c', `from PIL import Image; Image.new('RGB',(300,200),(10,20,30)).save(${JSON.stringify(path.join(d, 'fp.jpg'))},format='JPEG')`]);
      return fs.readFileSync(path.join(d, 'fp.jpg'));
    } finally {
      fs.rmSync(d, {recursive: true, force: true});
    }
  })();

  await syncNotion({
    root,
    config: {token: 'test-notion-token', dataSourceId: DATA_SOURCE_ID},
    fetchImpl: createMockNotion({
      queryPages: [
        notionPage({id: UUIDS[0], title: 'Foo', slug: 'foo', order: 10, coverUrl: u1}),
        notionPage({id: UUIDS[1], title: 'Foo Preview', slug: 'foo-preview', order: 20, coverUrl: u2}),
      ],
      media: {[u1]: SYNTH.large, [u2]: jpgBuf},
    }).fetchImpl,
  });
  const records = readJson(path.join(root, 'data/projects.json'));
  assert.equal(records[0].thumbnail, 'foo_preview.jpg');
  assert.equal(records[1].image, 'foo-preview.jpg');
  assert.notEqual(records[0].thumbnail, records[1].image);
});

test('rejects Draft corrupted assets, external images, >5MB images, missing Cover prop, duplicate UUID, and cursor cycles', async t => {
  const existing = [
    {
      id: UUIDS[0], slug: 'alpha', title: 'Alpha', visible: true, displayOrder: 10,
      summary: 'A', url: 'https://example.com/a', tags: ['AI'], image: 'alpha.png', width: 918, height: 419, body: [],
    },
    {
      id: UUIDS[1], slug: 'beta', title: 'Beta', visible: true, displayOrder: 20,
      summary: 'B', url: 'https://example.com/b', tags: ['AI'], image: 'beta.png', width: 918, height: 419, body: [],
    },
  ];
  const root = createWorkspace(t, existing);
  const config = {token: 'test-notion-token', dataSourceId: DATA_SOURCE_ID};
  const original = publishedState(root);

  // 1) External cover image rejected.
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [
          notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10, coverUrl: 'https://example.com/ext.png', coverType: 'external'}),
          notionPage({id: UUIDS[1], title: 'Beta', slug: 'beta', order: 20}),
        ],
      }).fetchImpl,
    }),
    /Notion-hosted file/,
  );
  assert.deepEqual(publishedState(root), original);

  // 2) >5MB image rejected.
  const oversizeUrl = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/big.png';
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [
          notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10, coverUrl: oversizeUrl}),
          notionPage({id: UUIDS[1], title: 'Beta', slug: 'beta', order: 20}),
        ],
        media: {[oversizeUrl]: Buffer.alloc(MAX_IMAGE_BYTES + 1, 1)},
      }).fetchImpl,
    }),
    /exceeds maximum size/,
  );
  assert.deepEqual(publishedState(root), original);

  // 3) Omitted Cover property when schema defines Cover -> rejected.
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [
          notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10, omitCoverProp: true}),
          notionPage({id: UUIDS[1], title: 'Beta', slug: 'beta', order: 20}),
        ],
      }).fetchImpl,
    }),
    /omitted expected Cover/,
  );

  // 3b) Missing Cover column in schema while existing projects have covers -> rejected.
  const schemaNoCover = defaultSchema();
  delete schemaNoCover.properties.Cover;
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        schema: schemaNoCover,
        queryPages: [
          notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10, omitCoverProp: true}),
          notionPage({id: UUIDS[1], title: 'Beta', slug: 'beta', order: 20, omitCoverProp: true}),
        ],
      }).fetchImpl,
    }),
    /missing the "Cover" property/,
  );

  // 3c) Malformed Cover property (null) and malformed Cover file entry [{}] -> rejected instead of silently clearing cover.
  const nullCoverPage = notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10});
  nullCoverPage.properties.Cover = null;
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [nullCoverPage, notionPage({id: UUIDS[1], title: 'Beta', slug: 'beta', order: 20})],
      }).fetchImpl,
    }),
    /malformed Cover property/,
  );

  const badCoverPage = notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10});
  badCoverPage.properties.Cover = {type: 'files', files: [{}]};
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [badCoverPage, notionPage({id: UUIDS[1], title: 'Beta', slug: 'beta', order: 20})],
      }).fetchImpl,
    }),
    /malformed Cover file entry/,
  );

  // 3d) Same-timestamp cover URL path swap between pass 1 and pass 2 -> rejected.
  const coverA = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/file-a/cover.png?X-Amz-Signature=s1';
  const coverB = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/file-b/cover.png?X-Amz-Signature=s2';
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [
          notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10, coverUrl: coverA}),
          notionPage({id: UUIDS[1], title: 'Beta', slug: 'beta', order: 20}),
        ],
        secondPassPages: [
          notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10, coverUrl: coverB}),
          notionPage({id: UUIDS[1], title: 'Beta', slug: 'beta', order: 20}),
        ],
        media: {[coverA]: SYNTH.small1},
      }).fetchImpl,
    }),
    /changed during sync/,
  );

  // 3e) Short legacy recId ("rec1") and duplicate equivalent UUIDs in existing snapshot -> rejected.
  const badIdRoot = createWorkspace(t, [{...existing[0], id: 'rec1'}]);
  await assert.rejects(
    syncNotion({
      root: badIdRoot, config,
      fetchImpl: createMockNotion({queryPages: [notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10})]}).fetchImpl,
    }),
    /unrecognized id format/,
  );
  const dupUuidRoot = createWorkspace(t, [
    existing[0],
    {...existing[1], id: UUIDS[0].replaceAll('-', '')},
  ]);
  await assert.rejects(
    syncNotion({
      root: dupUuidRoot, config,
      fetchImpl: createMockNotion({queryPages: [notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10})]}).fetchImpl,
    }),
    /duplicate equivalent UUIDs/,
  );
  assert.deepEqual(publishedState(root), original);

  // 4) Duplicate UUID in query -> rejected.
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [
          notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10}),
          notionPage({id: UUIDS[0], title: 'Alpha Dup', slug: 'alpha', order: 10}),
        ],
      }).fetchImpl,
    }),
    /Duplicate Notion page UUID/,
  );
  assert.deepEqual(publishedState(root), original);

  // 5) Metadata change with identical last_edited_time between pass 1 and pass 2 -> rejected.
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [
          notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10}),
          notionPage({id: UUIDS[1], title: 'Beta', slug: 'beta', order: 20}),
        ],
        secondPassPages: [
          notionPage({id: UUIDS[0], title: 'Alpha Changed', slug: 'alpha', order: 10}),
          notionPage({id: UUIDS[1], title: 'Beta', slug: 'beta', order: 20}),
        ],
      }).fetchImpl,
    }),
    /changed during sync/,
  );
  assert.deepEqual(publishedState(root), original);

  // 6) Pagination cursor cycle -> rejected cleanly.
  const cyclingClient = createNotionClient({
    token: 'test-notion-token',
    fetchImpl: async () => jsonResponse({results: [notionPage({id: UUIDS[0], title: 'A', slug: 'a', order: 1})], has_more: true, next_cursor: 'same-cursor'}),
  });
  await assert.rejects(cyclingClient.queryDataSource(DATA_SOURCE_ID), /cursor repeated/);

  // 7) Corrupted Draft frozen image on disk -> rejected cleanly!
  fs.writeFileSync(path.join(root, 'public/assets/alpha.png'), 'corrupted-not-a-png');
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [
          notionPage({id: UUIDS[0], title: 'Alpha', status: 'Draft', slug: 'alpha', order: 10}),
          notionPage({id: UUIDS[1], title: 'Beta', status: 'Published', slug: 'beta', order: 20}),
        ],
      }).fetchImpl,
    }),
    /Image processing failed|SHA-256/,
  );
  // Restore alpha.png and verify remaining safety guards.
  fs.writeFileSync(path.join(root, 'public/assets/alpha.png'), SYNTH.small1);

  // 8) Missing historical UUID -> rejected.
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({queryPages: [notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10})]}).fetchImpl,
    }),
    /Missing previously published/,
  );

  // 9) Incomplete query response -> rejected.
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [
          notionPage({id: UUIDS[0], title: 'Alpha', slug: 'alpha', order: 10}),
          notionPage({id: UUIDS[1], title: 'Beta', slug: 'beta', order: 20}),
        ],
        incompleteQuery: true,
      }).fetchImpl,
    }),
    /incomplete response/,
  );

  // 10) Published order collides with frozen Draft's old order -> rejected.
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [
          notionPage({id: UUIDS[0], title: 'Alpha', status: 'Draft', slug: 'alpha', order: 99}),
          notionPage({id: UUIDS[1], title: 'Beta', status: 'Published', slug: 'beta', order: 10}),
        ],
      }).fetchImpl,
    }),
    /Duplicate project displayOrder/,
  );

  // 11) All Archived -> zero visible projects guard aborts.
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [
          notionPage({id: UUIDS[0], title: 'Alpha', status: 'Archived', slug: 'alpha', order: 10}),
          notionPage({id: UUIDS[1], title: 'Beta', status: 'Archived', slug: 'beta', order: 20}),
        ],
      }).fetchImpl,
    }),
    /zero visible projects/,
  );

  // 12) Slug changed on existing Published project without ALLOW_SLUG_CHANGE -> rejected.
  await assert.rejects(
    syncNotion({
      root, config,
      fetchImpl: createMockNotion({
        queryPages: [
          notionPage({id: UUIDS[0], title: 'Alpha', status: 'Published', slug: 'alpha-new', order: 10}),
          notionPage({id: UUIDS[1], title: 'Beta', status: 'Published', slug: 'beta', order: 20}),
        ],
      }).fetchImpl,
    }),
    /slug changed/,
  );
  assert.deepEqual(publishedState(root), original);
});

test('corrupted local thumbnail is detected via manifest hash and regenerated on sync', async t => {
  const existing = [{
    id: UUIDS[0], slug: 'alpha', title: 'Alpha', visible: true, displayOrder: 10,
    summary: 'A', url: 'https://example.com/a', tags: ['AI'], image: 'alpha.png', width: 918, height: 419, body: [],
  }];
  const root = createWorkspace(t, existing);
  const coverUrl = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/large.png?X-Amz-Signature=s1';
  const config = {token: 'test-notion-token', dataSourceId: DATA_SOURCE_ID};
  const runSync = () => syncNotion({
    root,
    config,
    fetchImpl: createMockNotion({
      queryPages: [notionPage({id: UUIDS[0], title: 'Alpha', status: 'Published', slug: 'alpha', order: 10, coverUrl})],
      media: {[coverUrl]: SYNTH.large},
    }).fetchImpl,
  });

  const first = await runSync();
  assert.equal(first.reused, 0);
  const thumbPath = path.join(root, 'public/assets/alpha_preview.jpg');
  assert.equal(fs.existsSync(thumbPath), true);
  const validThumbHash = createHash('sha256').update(fs.readFileSync(thumbPath)).digest('hex');

  fs.writeFileSync(thumbPath, 'corrupted-bytes');
  const second = await runSync();
  assert.equal(second.reused, 0);
  assert.equal(createHash('sha256').update(fs.readFileSync(thumbPath)).digest('hex'), validThumbHash);

  const third = await runSync();
  assert.equal(third.reused, 1);

  // Oversized cached file (>5MB) with matching manifest hash must NOT be reused!
  const oversized = Buffer.alloc(MAX_IMAGE_BYTES + 16, 0x42);
  fs.writeFileSync(path.join(root, 'public/assets/alpha.png'), oversized);
  const manifestPath = path.join(root, 'data/media-manifest.json');
  const tamperedManifest = readJson(manifestPath);
  tamperedManifest.files['alpha.png'].sha256 = createHash('sha256').update(oversized).digest('hex');
  writeJson(manifestPath, tamperedManifest);
  const fourth = await runSync();
  assert.equal(fourth.reused, 0);
  assert.ok(fs.statSync(path.join(root, 'public/assets/alpha.png')).size <= MAX_IMAGE_BYTES);
});

test('media download enforces trusted Notion hosts and blocks SSRF/external/arbitrary S3 buckets', async () => {
  for (const bad of [
    'http://prod-files-secure.s3.us-west-2.amazonaws.com/a.png',
    'https://user:pass@prod-files-secure.s3.us-west-2.amazonaws.com/a.png',
    'https://127.0.0.1/a.png',
    'https://169.254.169.254/latest/meta-data/',
    'https://example.com/a.png',
    'https://evil-bucket.s3.us-west-2.amazonaws.com/a.png',
    'https://s3.us-west-2.amazonaws.com/unrelated-bucket/a.png',
    'https://evil.com/prod-files-secure.s3.us-west-2.amazonaws.com/a.png',
  ]) {
    assert.throws(() => validateDownloadUrl(bad));
  }
  assert.ok(validateDownloadUrl('https://prod-files-secure.s3.us-west-2.amazonaws.com/file.png'));
  assert.ok(validateDownloadUrl('https://s3.us-west-2.amazonaws.com/secure.notion-static.com/file.png'));
  await assert.rejects(
    downloadMediaBuffer('https://prod-files-secure.s3.us-west-2.amazonaws.com/file.png', {
      fetchImpl: async () => ({status: 302, headers: new Headers({location: 'https://evil-bucket.s3.us-west-2.amazonaws.com/file.png'})}),
    }),
    /untrusted media host/,
  );
});

test('Pillow pipeline strips metadata across static + animated GIF/WebP/APNG + PNG comments, handles RGB transparency, enforces pixel budget, and rejects SVG', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-media-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  execFileSync('python3', ['-c', `
from pathlib import Path
from PIL import Image
from PIL.PngImagePlugin import PngInfo
root = Path(${JSON.stringify(dir)})

# 1) 400x200 JPEG with EXIF Orientation=6 + Software tag
img = Image.new('RGB', (400, 200), (200, 80, 40))
exif = img.getexif()
exif[274] = 6
exif[305] = 'SecretCamera'
img.save(root / 'rotated.jpg', format='JPEG', exif=exif.tobytes())

# 1b) Progressive JPEG with COM segment injected between scans AND before EOI, plus trailing bytes after EOI
import io, struct, zlib
pbuf = io.BytesIO()
Image.new('RGB', (64, 48), (33, 120, 200)).save(pbuf, format='JPEG', progressive=True)
p_orig = pbuf.getvalue()
sos2 = p_orig.index(b'\\xff\\xda', p_orig.index(b'\\xff\\xda') + 2)
eoi = p_orig.rindex(b'\\xff\\xd9')
mid_tag = b'SecretBetweenScans'
eoi_tag = b'SecretPreEoi'
mid_seg = b'\\xff\\xfe' + struct.pack('>H', 2 + len(mid_tag)) + mid_tag
eoi_seg = b'\\xff\\xfe' + struct.pack('>H', 2 + len(eoi_tag)) + eoi_tag
(root / 'prog-mid.jpg').write_bytes(p_orig[:sos2] + mid_seg + p_orig[sos2:])
(root / 'prog-eoi.jpg').write_bytes(p_orig[:eoi] + eoi_seg + p_orig[eoi:])
(root / 'prog-tail.jpg').write_bytes(p_orig + b'TrailingSecret')

# 2) PNG with tEXt Comment metadata
info = PngInfo()
info.add_text('Comment', 'PrivateUserComment')
Image.new('RGB', (200, 120), (10, 20, 30)).save(root / 'comment.png', format='PNG', pnginfo=info)

# 3) Animated 2-frame GIF with Comment injected right before frame 2 AND after last frame (before 0x3B trailer)
f1 = Image.new('RGB', (120, 90), (255, 0, 0))
f2 = Image.new('RGB', (120, 90), (0, 255, 0))
f1.save(root / 'anim.gif', save_all=True, append_images=[f2], duration=100, loop=0)
gif_bytes = (root / 'anim.gif').read_bytes()
cmt = b'SecretGifComment'
offset = gif_bytes.index(b'\\x21\\xf9\\x04', gif_bytes.index(b'\\x21\\xf9\\x04') + 1)
cmt_ext = b'\\x21\\xfe' + bytes([len(cmt)]) + cmt + b'\\x00'
(root / 'anim.gif').write_bytes(gif_bytes[:offset] + cmt_ext + gif_bytes[offset:])
(root / 'anim-tail.gif').write_bytes(gif_bytes[:-1] + cmt_ext + gif_bytes[-1:])

# 3b) Corrupted 2nd-frame GIF (truncated mid-second-frame)
(root / 'bad-anim.gif').write_bytes(gif_bytes[:-10])

# 4) Animated 2-frame WebP with EXIF and distinct frame durations (210ms, 510ms)
w_exif = f1.getexif()
w_exif[305] = 'SecretWebpAuthor'
f1.save(root / 'anim.webp', format='WEBP', save_all=True, append_images=[f2], duration=[210, 510], loop=0, exif=w_exif.tobytes())

# 5) Animated 2-frame APNG with trailing tEXt chunk (injected before IEND)
f1.save(root / 'anim.png', format='PNG', save_all=True, append_images=[f2], duration=100, loop=0)
import struct, zlib
raw_apng = (root / 'anim.png').read_bytes()
payload = b'Comment\\x00PrivateUserComment'
chunk = struct.pack('>I', len(payload)) + b'tEXt' + payload + struct.pack('>I', zlib.crc32(b'tEXt' + payload) & 0xffffffff)
(root / 'anim.png').write_bytes(raw_apng[:-12] + chunk + raw_apng[-12:])

# 6) Large RGB PNG with transparency color key (>150KB)
import random
rng = random.Random(7)
raw_px = bytes(rng.getrandbits(8) for _ in range(1400 * 900 * 3))
rgb_t = Image.frombytes('RGB', (1400, 900), raw_px)
rgb_t.save(root / 'rgb-trans.png', format='PNG', transparency=(0, 0, 0))

# 7) SVG file
(root / 'vector.svg').write_text('<svg xmlns="http://www.w3.org/2000/svg"></svg>', encoding='utf-8')
`]);

  // 1) Rotated JPEG & progressive JPEG post-SOS / pre-EOI / post-EOI metadata stripped
  const rotatedOut = path.join(dir, 'rotated-clean.jpg');
  const rotatedRes = processImage(path.join(dir, 'rotated.jpg'), rotatedOut);
  assert.equal(rotatedRes.width, 200);
  assert.equal(rotatedRes.height, 400);
  for (const [src, dst, secret] of [
    ['prog-mid.jpg', 'prog-mid-clean.jpg', 'SecretBetweenScans'],
    ['prog-eoi.jpg', 'prog-eoi-clean.jpg', 'SecretPreEoi'],
    ['prog-tail.jpg', 'prog-tail-clean.jpg', 'TrailingSecret'],
  ]) {
    const outPath = path.join(dir, dst);
    processImage(path.join(dir, src), outPath);
    assert.equal(fs.readFileSync(outPath).includes(Buffer.from(secret)), false, `${src} leaked metadata`);
  }

  // 2) PNG comment stripped
  const commentOut = path.join(dir, 'comment-clean.png');
  processImage(path.join(dir, 'comment.png'), commentOut);
  assert.equal(fs.readFileSync(commentOut).includes(Buffer.from('PrivateUserComment')), false);

  // 3-5) Animated GIF (mid-stream & post-last-frame comment), WebP, APNG: preserve 2 frames AND strip all private metadata!
  for (const [src, dst, secret] of [
    ['anim.gif', 'anim-clean.gif', 'SecretGifComment'],
    ['anim-tail.gif', 'anim-tail-clean.gif', 'SecretGifComment'],
    ['anim.webp', 'anim-clean.webp', 'SecretWebpAuthor'],
    ['anim.png', 'anim-clean.png', 'PrivateUserComment'],
  ]) {
    const outPath = path.join(dir, dst);
    const prevPath = path.join(dir, `${dst}-prev.jpg`);
    const res = processImage(path.join(dir, src), outPath, prevPath, {minPreviewBytes: 1});
    assert.equal(res.animated, true, src);
    assert.equal(res.thumbnail, undefined, src);
    assert.equal(fs.readFileSync(outPath).includes(Buffer.from(secret)), false, `${src} leaked metadata`);
  }

  // Verify animated WebP preserved exact frame durations [210, 510].
  const webpDurations = execFileSync('python3', ['-c', `
from PIL import Image
im = Image.open(${JSON.stringify(path.join(dir, 'anim-clean.webp'))})
d = []
for i in range(im.n_frames):
    im.seek(i); im.load(); d.append(im.info.get('duration'))
print(d)
`], {encoding: 'utf8'}).trim();
  assert.equal(webpDurations, '[210, 510]');

  // 6) Large RGB transparent PNG -> preview generated & resized
  const rgbOut = path.join(dir, 'rgb-out.png');
  const rgbPrev = path.join(dir, 'rgb-prev.jpg');
  const rgbRes = processImage(path.join(dir, 'rgb-trans.png'), rgbOut, rgbPrev);
  assert.equal(rgbRes.thumbnail, 'rgb-prev.jpg');
  assert.equal(rgbRes.thumbnailWidth, 1280);

  // 7) SVG and truncated animated GIF rejected
  assert.throws(() => inspectImage(path.join(dir, 'vector.svg')), /Image processing failed/);
  assert.throws(() => inspectImage(path.join(dir, 'bad-anim.gif')), /Image processing failed/);
});
