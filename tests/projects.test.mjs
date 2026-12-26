import test from 'node:test';
import assert from 'node:assert/strict';
import {collectProjectAssets, normalizeAnalytics, normalizeProjects} from '../scripts/lib/projects.mjs';

const project = overrides => ({
  id: '11111111-1111-1111-1111-111111111111',
  slug: 'sample',
  title: '示例作品',
  visible: true,
  displayOrder: 1,
  url: 'https://example.com/project',
  summary: '简介',
  tags: ['工具'],
  image: 'sample.png',
  width: 1200,
  height: 750,
  ...overrides,
});

test('sorts visible projects numerically without mutating the source', () => {
  const records = [
    project({displayOrder: 10}),
    project({id: '22222222-2222-2222-2222-222222222222', slug: 'second', displayOrder: 2}),
  ];
  records.forEach(Object.freeze);
  Object.freeze(records);
  const result = normalizeProjects(records);
  assert.deepEqual(result.map(p => p.displayOrder), [2, 10]);
  assert.deepEqual(records.map(p => p.displayOrder), [10, 2]);
  assert.notEqual(result, records);
});

test('ignores hidden records before validation and accepts an empty array at normalization level', () => {
  assert.deepEqual(normalizeProjects([null, {}, {visible: false}, {visible: '是'}]), []);
  assert.equal(normalizeProjects([{visible: false, id: 'record-1'}, project()]).length, 1);
  assert.throws(() => normalizeProjects({}), /array/);
});

test('rejects duplicate visible identities and sort values', () => {
  for (const field of ['id', 'slug', 'displayOrder']) {
    const second = project({id: '22222222-2222-2222-2222-222222222222', slug: 'second', displayOrder: 2});
    second[field] = project()[field];
    assert.throws(() => normalizeProjects([project(), second]), new RegExp(`Duplicate project ${field}`));
  }
});

test('requires valid identity, content and finite numeric order', () => {
  for (const change of [
    {id: ''}, {title: ' '}, {slug: '../escape'}, {displayOrder: '1'}, {displayOrder: NaN},
    {displayOrder: Infinity}, {summary: null}, {sourceSummary: 1}, {tags: '工具'}, {tags: ['工具', null]},
    {kicker: 123}, {headline: false}, {format: {}}, {destination: []}, {action: 0},
  ]) assert.throws(() => normalizeProjects([project(change)]));
  assert.equal(normalizeProjects([project({displayOrder: 0, summary: '', tags: []})]).length, 1);
});

test('rejects malformed, credential-bearing, and non-web project URLs', () => {
  for (const url of ['https://', 'https://bad host/', '/relative', 'javascript:alert(1)', 'file:///tmp/a', 'https://user:pass@example.com/', 'https://token@example.com/', null]) {
    assert.throws(() => normalizeProjects([project({url})]), /URL/);
  }
  assert.equal(normalizeProjects([project({url: 'http://example.com/'})]).length, 1);
});

test('rejects asset traversal, unsafe filenames, non-image extensions, and orphan thumbnails', () => {
  for (const field of ['image', 'thumbnail']) {
    for (const name of ['../asset.png', '/asset.png', 'folder/asset.png', 'folder\\asset.png', 'a..png', 'a".png', 'a.png?x=1', 'a.png#part', 'demo.mp4', 'vector.svg', '']) {
      assert.throws(() => normalizeProjects([project({[field]: name})]), /filename/);
    }
  }
  assert.throws(() => normalizeProjects([project({image: null, thumbnail: 'thumb.jpg', thumbnailWidth: 400, thumbnailHeight: 250})]), /thumbnail requires an image/);
  assert.equal(normalizeProjects([project({image: null})]).length, 1);
});

test('requires real dimensions for images and thumbnails', () => {
  for (const value of [0, -1, 1.5, '100', undefined]) {
    assert.throws(() => normalizeProjects([project({width: value})]), /width/);
    assert.throws(() => normalizeProjects([project({thumbnail: 'thumb.jpg', thumbnailWidth: 400, thumbnailHeight: value})]), /thumbnailHeight/);
  }
  assert.equal(normalizeProjects([project({thumbnail: 'thumb.jpg', thumbnailWidth: 400, thumbnailHeight: 250})]).length, 1);
});

test('validates structured body AST blocks, links, nesting, and collects assets recursively', () => {
  const richBody = [
    {type: 'heading_2', richText: [{text: '背景'}]},
    {type: 'heading_3', richText: [{text: '动机'}]},
    {type: 'paragraph', richText: [{text: '访问 ', bold: true}, {text: '站点', href: 'https://example.com'}, {text: ' 或 ', italic: true}, {text: '发邮件', href: 'mailto:hi@example.com'}]},
    {type: 'bulleted_list', items: [{richText: [{text: '一级'}], children: [{type: 'numbered_list', items: [{richText: [{text: '二级'}]}]}]}]},
    {type: 'quote', richText: [{text: '引用'}], children: [{type: 'paragraph', richText: [{text: '子段'}]}]},
    {type: 'callout', icon: '💡', richText: [{text: '提示'}], children: [{type: 'image', file: 'sample-body-bbbb2222.png', width: 640, height: 360, alt: '提示图'}]},
    {type: 'code', language: 'js', text: 'console.log(1);', caption: [{text: '示例'}]},
    {type: 'table', hasColumnHeader: true, hasRowHeader: false, rows: [[[{text: '列1'}]], [[{text: '值1'}]]]},
    {type: 'divider'},
    {type: 'image', file: 'sample-body-aaaa1111.png', width: 1600, height: 900, alt: '架构图', thumbnail: 'sample-body-aaaa1111-preview.jpg', thumbnailWidth: 1280, thumbnailHeight: 720},
  ];
  const normalized = normalizeProjects([project({thumbnail: 'sample-preview.jpg', thumbnailWidth: 600, thumbnailHeight: 375, body: richBody})]);
  assert.deepEqual(
    [...collectProjectAssets(normalized)].sort(),
    ['sample-body-aaaa1111-preview.jpg', 'sample-body-aaaa1111.png', 'sample-body-bbbb2222.png', 'sample-preview.jpg', 'sample.png'],
  );

  // Reject dangerous link protocols, credentialed URLs, deep list nesting, unknown blocks, and invalid body images.
  assert.throws(() => normalizeProjects([project({body: [{type: 'paragraph', richText: [{text: 'xss', href: 'javascript:alert(1)'}]}]})]), /href/);
  assert.throws(() => normalizeProjects([project({body: [{type: 'paragraph', richText: [{text: 'data', href: 'data:text/html,hi'}]}]})]), /href/);
  assert.throws(() => normalizeProjects([project({body: [{type: 'paragraph', richText: [{text: 'cred', href: 'https://user@example.com/'}]}]})]), /href/);
  assert.throws(() => normalizeProjects([project({body: [{type: 'unknown_block'}]})]), /unsupported body block/);
  assert.throws(() => normalizeProjects([project({
    body: [{
      type: 'bulleted_list',
      items: [{
        richText: [{text: 'L1'}],
        children: [{
          type: 'bulleted_list',
          items: [{
            richText: [{text: 'L2'}],
            children: [{type: 'bulleted_list', items: [{richText: [{text: 'L3'}]}]}],
          }],
        }],
      }],
    }],
  })]), /nesting depth/);
  assert.throws(() => normalizeProjects([project({body: [{type: 'image', file: '../bad.png', width: 100, height: 100, alt: 'bad'}]})]), /filename/);
  assert.throws(() => normalizeProjects([project({body: [{type: 'image', file: 'ok.png', width: 100, height: 100, alt: ''}]})]), /alt/);
});

const analytics = {measurementId: 'G-ABC123', siteUrl: 'https://example.com/portfolio/'};

test('normalizes analytics and supports an explicit empty measurement ID override', () => {
  assert.deepEqual(normalizeAnalytics(analytics), analytics);
  assert.deepEqual(normalizeAnalytics(analytics, ''), {...analytics, measurementId: ''});
  assert.equal(normalizeAnalytics(analytics, ' G-XYZ789 ').measurementId, 'G-XYZ789');
  assert.equal(normalizeAnalytics({...analytics, siteUrl: 'https://EXAMPLE.com/'}).siteUrl, 'https://example.com/');
});

test('rejects invalid analytics configuration', () => {
  for (const measurementId of [null, 123, 'G-', 'UA-123', 'G-abc']) {
    assert.throws(() => normalizeAnalytics({...analytics, measurementId}), /measurement ID/);
  }
  for (const siteUrl of ['http://example.com/', 'https://example.com/portfolio', 'https://user:pass@example.com/', 'https://example.com/?x=1', 'https://example.com/#fragment', 'https://example.com/?', 'https://example.com/#', 'https://', null]) {
    assert.throws(() => normalizeAnalytics({...analytics, siteUrl}), /siteUrl/);
  }
  assert.throws(() => normalizeAnalytics(null), /configuration/);
});
