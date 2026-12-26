"""Validate generated pages and public snapshots against safety and consistency rules."""

import argparse
import json
import os
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent

PRIVATE_MARKERS = (
    'app_secret',
    'access_token',
    'refresh_token',
    'file_token',
    'ntn_',
    'secret_',
    'X-Amz-Signature',
    'X-Amz-Credential',
    'X-Amz-Security-Token',
    'X-Amz-Algorithm',
    'prod-files-secure.s3',
    'secure.notion-static.com',
    'Authorization: Bearer',
)
TEXT_EXTENSIONS = {'.html', '.css', '.js', '.mjs', '.json', '.md', '.txt'}
VOID_TAGS = {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'}


class Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.links = []  # tuples of (tag, attr, value, attrs)
        self.ids = set()
        self.h1s = 0
        self.cards = []
        self.card_indexes = []
        self.lang = None
        self.body = {}
        self.analytics = []
        self.events = []
        self.images = []
        self.cover_images = []
        self.body_images = []
        self.image_links = []
        self.body_image_links = []
        self.videos = []
        self.sources = []
        self.title = ''
        self._in_title = False
        self._in_card_index = False
        self._tag_stack = []

    def _in_class(self, class_name):
        return any(class_name in classes for _, classes in self._tag_stack)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        classes = set((attrs.get('class') or '').split())
        if 'id' in attrs:
            self.ids.add(attrs['id'])
        if tag == 'html':
            self.lang = attrs.get('lang')
        elif tag == 'body':
            self.body = attrs
        elif tag == 'script' and (
            'data-measurement-id' in attrs
            or (attrs.get('src') or '').split('?', 1)[0].endswith('analytics.js')
        ):
            self.analytics.append(attrs)
        elif tag == 'h1':
            self.h1s += 1
        elif tag == 'title':
            self._in_title = True
        elif tag == 'img':
            self.images.append(attrs)
            if self._in_class('detail-image-link'):
                self.cover_images.append(attrs)
            elif self._in_class('detail-body'):
                self.body_images.append(attrs)
        elif tag == 'video':
            self.videos.append(attrs)
        elif tag == 'source':
            self.sources.append(attrs)
        if 'data-analytics-event' in attrs:
            self.events.append(attrs)
        if 'project-card' in classes:
            self.cards.append(attrs)
        if 'detail-image-link' in classes:
            self.image_links.append(attrs)
        if 'body-image-link' in classes:
            self.body_image_links.append(attrs)
        if 'card-index' in classes:
            self.card_indexes.append('')
            self._in_card_index = True
        for key in ('href', 'src', 'poster'):
            if key in attrs:
                self.links.append((tag, key, attrs[key], attrs))
        if tag not in VOID_TAGS:
            self._tag_stack.append((tag, classes))

    def handle_endtag(self, tag):
        if tag == 'title':
            self._in_title = False
        elif tag == 'span':
            self._in_card_index = False
        for index in range(len(self._tag_stack) - 1, -1, -1):
            if self._tag_stack[index][0] == tag:
                del self._tag_stack[index:]
                break

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        if self._in_card_index:
            self.card_indexes[-1] += data


def collect_body_images(blocks):
    images = []
    if not isinstance(blocks, list):
        return images
    for block in blocks:
        if not isinstance(block, dict):
            continue
        if block.get('type') == 'image':
            images.append(block)
        children = block.get('children')
        if isinstance(children, list):
            images.extend(collect_body_images(children))
        items = block.get('items')
        if isinstance(items, list):
            for item in items:
                if isinstance(item, dict) and isinstance(item.get('children'), list):
                    images.extend(collect_body_images(item['children']))
    return images


def scan_text_for_secrets(filename: Path, text: str, errors: list):
    for marker in PRIVATE_MARKERS:
        if marker in text:
            errors.append(f'{filename}: unexpected private source data: {marker}')


def scan_paths(paths, errors: list, cached_contents=None):
    seen = set()
    cached_contents = cached_contents or {}
    for target in paths:
        resolved = target.resolve()
        files = [resolved] if resolved.is_file() else sorted(resolved.rglob('*')) if resolved.is_dir() else []
        for filename in files:
            if not filename.is_file() or filename in seen:
                continue
            if filename.suffix.lower() not in TEXT_EXTENSIONS:
                continue
            seen.add(filename)
            try:
                text = cached_contents.get(filename)
                if text is None:
                    text = filename.read_text(encoding='utf-8')
            except (OSError, UnicodeError) as error:
                errors.append(f'{filename}: cannot read text file: {error}')
                continue
            scan_text_for_secrets(filename, text, errors)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--site-dir', type=Path, default=ROOT / 'dist')
    parser.add_argument('--projects-file', type=Path, default=ROOT / 'data/projects.json')
    parser.add_argument('--analytics-file', type=Path, default=ROOT / 'data/analytics.json')
    parser.add_argument('--scan-path', type=Path, action='append', default=[])
    parser.add_argument('--scan-only', action='store_true')
    args = parser.parse_args()

    errors = []
    if args.scan_only:
        targets = args.scan_path or [ROOT / 'data']
        scan_paths(targets, errors)
        if errors:
            raise SystemExit('\n'.join(errors))
        print(f'Scanned {len(targets)} path(s) for secrets and signed URLs.')
        return

    dist = args.site_dir.resolve()
    try:
        records = json.loads(args.projects_file.read_text(encoding='utf-8'))
        projects = sorted(
            (project for project in records if project.get('visible') is True),
            key=lambda project: project['displayOrder'],
        )
        analytics = json.loads(args.analytics_file.read_text(encoding='utf-8'))
        measurement_id = os.environ.get('GA4_MEASUREMENT_ID', analytics['measurementId']).strip()
        site_url = analytics['siteUrl']
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        raise SystemExit(f'Cannot read check inputs: {error}') from error

    def require(condition, message):
        if not condition:
            errors.append(message)
        return condition

    require(len(projects) > 0, 'Portfolio must contain at least one visible project.')

    pages = {}
    contents = {}
    require(dist.is_dir(), f'Missing site directory: {dist}')
    for filename in sorted(dist.rglob('*.html')):
        try:
            content = filename.read_text(encoding='utf-8')
            page = Page()
            page.feed(content)
            page.close()
        except (OSError, ValueError) as error:
            errors.append(f'{filename}: cannot read page: {error}')
            continue
        pages[filename] = page
        contents[filename] = content
        require(page.h1s == 1, f'{filename}: expected one h1, found {page.h1s}')
        require(page.lang == 'zh-CN', f'{filename}: missing Chinese language')
        require(len(page.videos) == 0 and len(page.sources) == 0, f'{filename}: unexpected video elements')
        for image in page.images:
            require(bool(image.get('alt')), f'{filename}: image without alt text: {image.get("src")}')

    for filename, page in pages.items():
        for tag, attr, link, attrs in page.links:
            if not require(isinstance(link, str) and bool(link), f'{filename}: empty href, src or poster'):
                continue
            try:
                parsed = urlsplit(link)
            except ValueError as error:
                errors.append(f'{filename}: invalid URL {link!r}: {error}')
                continue
            if parsed.scheme:
                scheme = parsed.scheme.lower()
                if tag == 'link' and attr == 'href' and attrs.get('rel') == 'icon' and link.startswith('data:image/svg+xml,'):
                    continue
                allowed = {'http', 'https', 'mailto'} if tag == 'a' and attr == 'href' else {'http', 'https'}
                require(scheme in allowed, f'{filename}: disallowed URL scheme {scheme!r} in <{tag} {attr}>: {link}')
                continue
            if parsed.netloc:
                errors.append(f'{filename}: protocol-relative URL is not allowed: {link}')
                continue
            require(not parsed.path.startswith('/'), f'{filename}: absolute path breaks repository hosting: {link}')
            target = (filename.parent / unquote(parsed.path)).resolve() if parsed.path else filename
            if target.is_dir():
                target /= 'index.html'
            if not require(target.is_relative_to(dist), f'{filename}: link escapes public directory: {link}'):
                continue
            if not require(target.is_file(), f'{filename}: missing asset or page: {link}'):
                continue
            if parsed.fragment and target in pages:
                require(unquote(parsed.fragment) in pages[target].ids, f'{filename}: missing anchor: {link}')

        expected_scripts = 1 if measurement_id else 0
        require(len(page.analytics) == expected_scripts,
                f'{filename}: expected {expected_scripts} analytics script(s), found {len(page.analytics)}')
        for script in page.analytics:
            require(script.get('data-measurement-id') == measurement_id, f'{filename}: wrong GA4 measurement ID')
            require(script.get('data-site-url') == site_url, f'{filename}: wrong GA4 site URL')
            require('defer' in script, f'{filename}: analytics should not block rendering')
            expected_source = './analytics.js' if filename.parent == dist else '../../analytics.js'
            require(script.get('src') == expected_source, f'{filename}: wrong analytics loader path')
        profiles = [event for event in page.events if event.get('data-analytics-event') == 'profile_click']
        require(len(profiles) == 4, f'{filename}: expected four personal-link tracking elements')

    expected_slugs = [project['slug'] for project in projects]
    expected_positions = [str(index + 1) for index in range(len(projects))]
    for entry in ('index.html', 'portfolio.html'):
        filename = dist / entry
        page = pages.get(filename)
        if not require(page is not None, f'Missing homepage: {filename}'):
            continue
        require(page.body.get('data-page-type') == 'portfolio', f'{filename}: wrong page type')
        require(len(page.cards) == len(projects), f'{filename}: card count does not match visible records')
        require([card.get('data-project-id') for card in page.cards] == expected_slugs,
                f'{filename}: cards do not follow displayOrder')
        require([card.get('data-position') for card in page.cards] == expected_positions,
                f'{filename}: card tracking positions do not match display order')
        require(page.card_indexes == [f'{index + 1:02d}' for index in range(len(projects))],
                f'{filename}: displayed card numbers do not match display order')
        require([image.get('src') for image in page.images] == [
            f'./assets/{project.get("thumbnail") or project["image"]}' for project in projects if project.get('image')
        ], f'{filename}: card previews do not match visible records')
        for card, project in zip(page.cards, projects):
            require(card.get('href') == f'./projects/{project["slug"]}/index.html',
                    f'{filename}: wrong detail link for {project["title"]}')
            require(card.get('data-analytics-event') == 'project_open' and card.get('data-placement') == 'grid',
                    f'{filename}: wrong card tracking for {project["title"]}')
    if dist / 'index.html' in contents and dist / 'portfolio.html' in contents:
        require(contents[dist / 'index.html'] == contents[dist / 'portfolio.html'],
                'index.html and portfolio.html must contain the same homepage')

    expected_details = {dist / 'projects' / slug / 'index.html' for slug in expected_slugs}
    actual_details = set((dist / 'projects').glob('*/index.html'))
    require(actual_details == expected_details, 'Detail pages do not match visible records')
    for index, project in enumerate(projects):
        filename = dist / 'projects' / project['slug'] / 'index.html'
        page = pages.get(filename)
        if not require(page is not None, f'Missing detail page for {project["title"]}: {filename}'):
            continue
        require(page.title == f'{project["title"]} · Tim 的作品集', f'{filename}: wrong detail page title')
        require(page.body.get('data-page-type') == 'project', f'{filename}: wrong page type')
        require(page.body.get('data-project-id') == project['slug'], f'{filename}: wrong analytics project')
        next_index = (index + 1) % len(projects)
        next_project = projects[next_index]
        next_links = [event for event in page.events if event.get('data-placement') == 'next_project']
        if require(len(next_links) == 1, f'{filename}: expected one next-project link'):
            link = next_links[0]
            require(link.get('href') == f'../{next_project["slug"]}/index.html', f'{filename}: wrong next project')
            require(link.get('data-analytics-event') == 'project_open'
                    and link.get('data-project-id') == next_project['slug']
                    and link.get('data-position') == str(next_index + 1),
                    f'{filename}: wrong next-project tracking position')
        visits = [event for event in page.events if event.get('data-analytics-event') == 'project_outbound']
        require(len(visits) == 2 and {event.get('data-placement') for event in visits} == {'hero', 'bottom'},
                f'{filename}: expected hero and bottom outbound tracking')
        for visit in visits:
            require(visit.get('href') == project['url'] and visit.get('data-project-id') == project['slug'],
                    f'{filename}: outbound link does not match the project')

        preview = project.get('thumbnail') or project.get('image')
        expected_cover = [f'../../assets/{preview}'] if project.get('image') else []
        expected_cover_links = [f'../../assets/{project["image"]}'] if project.get('image') else []
        body_images = collect_body_images(project.get('body'))
        expected_body_imgs = [f'../../assets/{b.get("thumbnail") or b["file"]}' for b in body_images]
        expected_body_links = [f'../../assets/{b["file"]}' for b in body_images]

        require([img.get('src') for img in page.cover_images] == expected_cover,
                f'{filename}: wrong project cover preview')
        require([link.get('href') for link in page.image_links] == expected_cover_links,
                f'{filename}: original cover link does not match the project')
        require([img.get('src') for img in page.body_images] == expected_body_imgs,
                f'{filename}: body images do not match project body')
        require([link.get('href') for link in page.body_image_links] == expected_body_links,
                f'{filename}: body original image links do not match project body')
        require(len(page.images) == len(page.cover_images) + len(page.body_images),
                f'{filename}: unexpected image outside cover or body')
        require(len(page.videos) == 0 and len(page.sources) == 0,
                f'{filename}: unexpected video elements on detail page')

    scan_targets = [dist, args.projects_file, args.analytics_file, *args.scan_path]
    scan_paths(scan_targets, errors, cached_contents=contents)

    if errors:
        raise SystemExit('\n'.join(errors))
    print(f'Checked {len(pages)} pages, {len(projects)} visible records, links, assets, ordering and GA4 configuration.')


if __name__ == '__main__':
    main()
