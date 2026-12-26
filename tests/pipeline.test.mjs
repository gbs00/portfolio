import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {buildSite, projectRoot} from '../scripts/build.mjs';
import {replacePaths} from '../scripts/lib/files.mjs';

const writeJson = (filename, value) => fs.writeFileSync(filename, JSON.stringify(value, null, 2) + '\n');

function createFixturePngs(dir) {
  execFileSync('python3', ['-c', `
from pathlib import Path
from PIL import Image
root = Path(${JSON.stringify(dir)})
Image.new('RGB', (918, 419), (30, 60, 80)).save(root / 'sample.png', format='PNG')
Image.new('RGB', (1280, 800), (80, 120, 100)).save(root / 'sample_body_12345678.png', format='PNG')
`]);
}

function fixture(t, {withEditorial = false} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-pipeline-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  for (const directory of ['data', 'src', 'public/assets']) fs.mkdirSync(path.join(root, directory), {recursive: true});
  for (const filename of ['styles.css', 'analytics.js']) {
    fs.copyFileSync(path.join(projectRoot, 'src', filename), path.join(root, 'src', filename));
  }
  createFixturePngs(path.join(root, 'public/assets'));
  const project = {
    id: '11111111-1111-1111-1111-111111111111',
    slug: 'sample',
    title: '示例作品',
    visible: true,
    displayOrder: 1,
    summary: '简介',
    url: 'https://example.com/project',
    tags: ['工具'],
    format: '网页应用',
    kicker: 'DEMO',
    headline: '副标题',
    destination: 'Example',
    action: '访问示例',
    image: 'sample.png',
    imageAlt: '示例预览',
    width: 918,
    height: 419,
    body: [
      {type: 'heading_2', richText: [{text: '关于作品'}]},
      {type: 'paragraph', richText: [{text: '正文内容 ', bold: true}, {text: '外链', href: 'https://example.com/docs'}]},
      {type: 'bulleted_list', items: [
        {
          richText: [{text: '要点一'}],
          children: [
            {type: 'numbered_list', items: [{richText: [{text: '子项'}]}]},
            {type: 'image', file: 'sample_body_12345678.png', width: 1280, height: 800, alt: '正文截图', caption: [{text: '正文截图说明'}]},
          ],
        },
      ]},
      {type: 'callout', icon: '📌', richText: [{text: '提示信息'}]},
      {type: 'code', language: 'js', text: 'const x = 1 < 2;', caption: [{text: '代码片段'}]},
      {type: 'table', hasColumnHeader: true, hasRowHeader: true, rows: [[[{text: '维度'}], [{text: '说明'}]], [[{text: '形态'}], [{text: '静态站'}]]]},
      {type: 'divider'},
    ],
  };
  writeJson(path.join(root, 'data/projects.json'), [project]);
  if (withEditorial) {
    writeJson(path.join(root, 'data/editorial.json'), {
      sample: {action: '旧版不应混入按钮', headline: '旧版不应混入副标题'},
    });
  }
  writeJson(path.join(root, 'data/analytics.json'), {measurementId: 'G-TEST123', siteUrl: 'https://example.com/portfolio/'});
  return {root, project, dist: path.join(root, 'dist')};
}

function fileHashes(directory) {
  const files = {};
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

test('builds a complete site without editorial.json, copies nested body images, ignores editorial for Notion records, and reproduces bytes', t => {
  const {root, dist} = fixture(t, {withEditorial: true});
  assert.equal(fs.existsSync(dist), false);
  const result = buildSite({root});
  assert.equal(result.projects, 1);
  assert.equal(result.pages, 3);
  for (const filename of [
    'index.html', 'portfolio.html', 'projects/sample/index.html',
    'styles.css', 'analytics.js', 'assets/sample.png', 'assets/sample_body_12345678.png', '.nojekyll',
  ]) {
    assert.equal(fs.existsSync(path.join(dist, filename)), true, filename);
  }
  const detailHtml = fs.readFileSync(path.join(dist, 'projects/sample/index.html'), 'utf8');
  assert.match(detailHtml, /<article class="detail-body">/);
  assert.match(detailHtml, /class="body-callout"/);
  assert.match(detailHtml, /class="body-table-wrap"/);
  assert.match(detailHtml, /class="body-image-link" href="\.\.\/\.\.\/assets\/sample_body_12345678\.png"/);
  assert.doesNotMatch(detailHtml, /旧版不应混入/);
  assert.doesNotMatch(detailHtml, /<video\b/);

  const first = fileHashes(dist);
  buildSite({root});
  assert.deepEqual(fileHashes(dist), first);
});

test('refuses to build an empty portfolio and preserves prior dist', t => {
  const {root, dist} = fixture(t);
  buildSite({root});
  const original = fileHashes(dist);
  writeJson(path.join(root, 'data/projects.json'), []);
  assert.throws(() => buildSite({root}), /empty portfolio/);
  assert.deepEqual(fileHashes(dist), original);
});

test('empty body falls back cleanly to summary and missing body image leaves last dist intact', t => {
  const {root, project, dist} = fixture(t);
  project.body = [];
  project.summary = '仅展示摘要回退';
  writeJson(path.join(root, 'data/projects.json'), [project]);
  buildSite({root});
  const html = fs.readFileSync(path.join(dist, 'projects/sample/index.html'), 'utf8');
  assert.match(html, /仅展示摘要回退/);
  const original = fileHashes(dist);

  project.body = [{type: 'image', file: 'missing_body.png', width: 400, height: 300, alt: '缺失'}];
  writeJson(path.join(root, 'data/projects.json'), [project]);
  assert.throws(() => buildSite({root}), /ENOENT/);
  assert.deepEqual(fileHashes(dist), original);
});

test('escapes XSS payloads in metadata, richText, and code blocks', t => {
  const {root, project, dist} = fixture(t);
  project.title = 'A & B <精选> "作品"';
  project.summary = '<script>alert("hello")</script>';
  project.tags = ['<工具>'];
  project.url = 'https://example.com/?a=1&b="quoted"';
  project.body = [
    {type: 'paragraph', richText: [{text: '<img src=x onerror=1>', bold: true}]},
    {type: 'code', language: 'html', text: '<script>evil()</script>'},
  ];
  writeJson(path.join(root, 'data/projects.json'), [project]);
  buildSite({root});
  const html = fs.readFileSync(path.join(dist, 'projects/sample/index.html'), 'utf8');
  assert.match(html, /A &amp; B &lt;精选&gt; &quot;作品&quot;/);
  assert.match(html, /&lt;img src=x onerror=1&gt;/);
  assert.match(html, /&lt;script&gt;evil\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /<script>evil/);
});

test('check.py rejects disallowed URL schemes, homepage videos, and private/signed URL leaks', t => {
  const {root, dist} = fixture(t);
  buildSite({root});
  const detailPath = path.join(dist, 'projects/sample/index.html');
  const originalHtml = fs.readFileSync(detailPath, 'utf8');

  // Inject javascript: href into built HTML and verify check.py catches it.
  fs.writeFileSync(detailPath, originalHtml.replace('https://example.com/docs', 'javascript:alert(1)'));
  assert.throws(() => execFileSync('python3', [
    path.join(projectRoot, 'scripts/check.py'),
    '--site-dir', dist,
    '--projects-file', path.join(root, 'data/projects.json'),
    '--analytics-file', path.join(root, 'data/analytics.json'),
  ], {stdio: 'pipe'}));
  fs.writeFileSync(detailPath, originalHtml);

  // Inject <video> into homepage and verify check.py rejects it.
  const indexPath = path.join(dist, 'index.html');
  const portfolioPath = path.join(dist, 'portfolio.html');
  const originalHome = fs.readFileSync(indexPath, 'utf8');
  const withVideo = originalHome.replace('</main>', '<video></video></main>');
  fs.writeFileSync(indexPath, withVideo);
  fs.writeFileSync(portfolioPath, withVideo);
  assert.throws(() => execFileSync('python3', [
    path.join(projectRoot, 'scripts/check.py'),
    '--site-dir', dist,
    '--projects-file', path.join(root, 'data/projects.json'),
    '--analytics-file', path.join(root, 'data/analytics.json'),
  ], {stdio: 'pipe'}));
  fs.writeFileSync(indexPath, originalHome);
  fs.writeFileSync(portfolioPath, originalHome);

  // Inject Notion token & S3 signed URL markers into data/ and verify --scan-only catches them.
  for (const leaked of ['ntn_1234567890secret', 'https://prod-files-secure.s3.us-west-2.amazonaws.com/a?X-Amz-Signature=abc']) {
    const leakFile = path.join(root, 'data/leak.json');
    writeJson(leakFile, {note: leaked});
    assert.throws(() => execFileSync('python3', [
      path.join(projectRoot, 'scripts/check.py'),
      '--scan-only', '--scan-path', path.join(root, 'data'),
    ], {stdio: 'pipe'}));
    fs.rmSync(leakFile);
  }
});

test('publishing multiple paths rolls back earlier replacements if a later target fails', t => {
  const {root} = fixture(t);
  const staged = path.join(root, 'staged');
  fs.mkdirSync(staged);
  fs.writeFileSync(path.join(staged, 'first'), 'new first');
  fs.writeFileSync(path.join(staged, 'second'), 'new second');
  const firstTarget = path.join(root, 'first');
  fs.writeFileSync(firstTarget, 'original first');
  const blockedDirectory = path.join(root, 'blocked');
  fs.writeFileSync(blockedDirectory, 'existing file');
  assert.throws(() => replacePaths([
    {source: path.join(staged, 'first'), target: firstTarget},
    {source: path.join(staged, 'second'), target: path.join(blockedDirectory, 'second')},
  ]));
  assert.equal(fs.readFileSync(firstTarget, 'utf8'), 'original first');
  assert.equal(fs.readFileSync(blockedDirectory, 'utf8'), 'existing file');
});
