"""Cross-platform image inspection, metadata sanitization, and preview generation via Pillow."""

import argparse
import hashlib
import json
import os
import shutil
import struct
import sys
import tempfile
import warnings
from pathlib import Path

from PIL import Image, ImageOps
from PIL.PngImagePlugin import PngInfo

MAX_IMAGE_PIXELS = 40_000_000
Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
warnings.simplefilter('error', Image.DecompressionBombWarning)

ALLOWED_FORMATS = {
    'PNG': '.png',
    'JPEG': '.jpg',
    'GIF': '.gif',
    'WEBP': '.webp',
}
DEFAULT_MIN_PREVIEW_BYTES = 150 * 1024
DEFAULT_MAX_PREVIEW_DIMENSION = 1280
DEFAULT_MAX_BYTES = 5 * 1024 * 1024
PREVIEW_BACKGROUND = (251, 252, 249)
SENSITIVE_INFO_KEYS = ('exif', 'xmp', 'XML:com.adobe.xmp', 'comment', 'photoshop', 'app13')


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        for chunk in iter(lambda: handle.read(65536), b''):
            digest.update(chunk)
    return digest.hexdigest()


def is_animated(img: Image.Image) -> bool:
    return bool(getattr(img, 'is_animated', False) and getattr(img, 'n_frames', 1) > 1)


def assert_pixel_budget(width: int, height: int, name: str):
    if width <= 0 or height <= 0:
        raise ValueError(f'Invalid image dimensions for {name}')
    if width * height > MAX_IMAGE_PIXELS:
        raise ValueError(f'Image pixel count ({width}x{height}) exceeds limit ({MAX_IMAGE_PIXELS}) for {name}')


def has_frame_sensitive_metadata(img: Image.Image) -> bool:
    exif = img.getexif()
    if exif and len(exif) > 0:
        return True
    for key in SENSITIVE_INFO_KEYS:
        if img.info.get(key):
            return True
    text_chunks = getattr(img, 'text', None)
    if isinstance(text_chunks, dict) and len(text_chunks) > 0:
        return True
    return False


def _read_raw_bytes(img: Image.Image, source: Path | None = None) -> bytes | None:
    if source is not None:
        return source.read_bytes()
    fp = getattr(img, 'fp', None)
    if fp is not None and hasattr(fp, 'tell') and hasattr(fp, 'seek') and hasattr(fp, 'read'):
        try:
            pos = fp.tell()
            fp.seek(0)
            data = fp.read()
            fp.seek(pos)
            return data
        except Exception:
            return None
    return None


def _gif_has_sensitive_blocks(data: bytes) -> bool:
    if len(data) < 13 or data[:6] not in (b'GIF87a', b'GIF89a'):
        return True
    pos = 13
    packed = data[10]
    if packed & 0x80:
        pos += 3 * (2 ** ((packed & 0x07) + 1))

    def skip_sub_blocks(offset: int) -> int:
        while offset < len(data):
            block_len = data[offset]
            offset += 1
            if block_len == 0:
                return offset
            offset += block_len
        return -1

    while pos < len(data):
        introducer = data[pos]
        if introducer == 0x3B:  # Trailer
            return pos + 1 < len(data)
        if introducer == 0x2C:  # Image Descriptor
            if pos + 10 > len(data):
                return True
            local_packed = data[pos + 9]
            pos += 10
            if local_packed & 0x80:
                pos += 3 * (2 ** ((local_packed & 0x07) + 1))
            pos += 1  # LZW minimum code size
            pos = skip_sub_blocks(pos)
            if pos < 0:
                return True
            continue
        if introducer == 0x21:  # Extension
            if pos + 2 > len(data):
                return True
            label = data[pos + 1]
            pos += 2
            if label in (0xFE, 0x01):  # Comment or Plain Text extension
                return True
            if label == 0xFF:  # Application Extension
                if pos >= len(data):
                    return True
                app_len = data[pos]
                if app_len != 11 or pos + 1 + 11 > len(data):
                    return True
                app_id = data[pos + 1:pos + 12]
                if app_id not in (b'NETSCAPE2.0', b'ANIMEXTS1.0'):
                    return True
                pos = skip_sub_blocks(pos + 1 + app_len)
                if pos < 0:
                    return True
                continue
            if label == 0xF9:  # Graphic Control Extension
                pos = skip_sub_blocks(pos)
                if pos < 0:
                    return True
                continue
            return True
        return True
    return False


def _png_has_sensitive_chunks(data: bytes) -> bool:
    if len(data) < 8 or data[:8] != b'\x89PNG\r\n\x1a\n':
        return True
    pos = 8
    sensitive_chunks = {b'tEXt', b'zTXt', b'iTXt', b'eXIf', b'tIME'}
    while pos + 12 <= len(data):
        length = struct.unpack('>I', data[pos:pos + 4])[0]
        chunk_type = data[pos + 4:pos + 8]
        if chunk_type in sensitive_chunks:
            return True
        next_pos = pos + 12 + length
        if next_pos > len(data):
            return True
        pos = next_pos
        if chunk_type == b'IEND':
            return pos < len(data)
    return True


def _webp_has_sensitive_chunks(data: bytes) -> bool:
    if len(data) < 12 or data[:4] != b'RIFF' or data[8:12] != b'WEBP':
        return True
    pos = 12
    while pos + 8 <= len(data):
        fourcc = data[pos:pos + 4]
        size = struct.unpack('<I', data[pos + 4:pos + 8])[0]
        if fourcc in (b'EXIF', b'XMP '):
            return True
        pos += 8 + size + (size & 1)
    return False


def _jpeg_has_sensitive_segments(data: bytes) -> bool:
    if len(data) < 2 or data[:2] != b'\xff\xd8':
        return True
    pos = 2
    n = len(data)
    while pos < n:
        if data[pos] != 0xFF:
            return True
        while pos < n and data[pos] == 0xFF:
            pos += 1
        if pos >= n:
            return True
        marker = data[pos]
        pos += 1
        if marker == 0xD9:  # EOI — reject any trailing data after EOI
            return pos < n
        if marker == 0x01 or 0xD0 <= marker <= 0xD7:
            continue
        if pos + 2 > n:
            return True
        seg_len = struct.unpack('>H', data[pos:pos + 2])[0]
        if seg_len < 2 or pos + seg_len > n:
            return True
        if marker == 0xFE or (0xE1 <= marker <= 0xEF and marker not in (0xE2, 0xEE)):
            # COM, APP1 (EXIF/XMP), APP3..APP15 (IPTC/Photoshop/Meta/etc.), excluding APP0(JFIF), APP2(ICC), APP14(Adobe)
            return True
        pos += seg_len
        if marker == 0xDA:  # SOS — skip entropy-coded scan until next real marker (supports progressive multi-scan)
            while pos < n:
                if data[pos] != 0xFF:
                    pos += 1
                    continue
                ff_start = pos
                while pos < n and data[pos] == 0xFF:
                    pos += 1
                if pos >= n:
                    return True
                nxt = data[pos]
                if nxt == 0x00 or 0xD0 <= nxt <= 0xD7:  # stuffed 0xFF or RSTn
                    pos += 1
                    continue
                pos = ff_start  # resume main marker loop at this real marker
                break
    return True


def has_container_sensitive_metadata(fmt: str, data: bytes | None) -> bool:
    if not data:
        return False
    if fmt == 'GIF':
        return _gif_has_sensitive_blocks(data)
    if fmt == 'PNG':
        return _png_has_sensitive_chunks(data)
    if fmt == 'WEBP':
        return _webp_has_sensitive_chunks(data)
    if fmt == 'JPEG':
        return _jpeg_has_sensitive_segments(data)
    return False


def has_sensitive_metadata(img: Image.Image, source: Path | None = None) -> bool:
    """Inspect container chunks/blocks and every frame (including trailing GIF comments & APNG text)."""
    fmt = (img.format or '').upper()
    raw_bytes = _read_raw_bytes(img, source)
    if has_container_sensitive_metadata(fmt, raw_bytes):
        return True
    if has_frame_sensitive_metadata(img):
        return True
    if is_animated(img):
        n_frames = int(getattr(img, 'n_frames', 1))
        for index in range(n_frames):
            img.seek(index)
            img.load()
            if has_frame_sensitive_metadata(img):
                return True
        img.seek(0)
    else:
        img.load()
        if has_frame_sensitive_metadata(img):
            return True
    return False


def to_rgb_for_jpeg(img: Image.Image) -> Image.Image:
    has_alpha = img.mode in ('RGBA', 'LA', 'PA') or 'transparency' in img.info
    if has_alpha:
        rgba = img.convert('RGBA')
        canvas = Image.new('RGB', rgba.size, PREVIEW_BACKGROUND)
        canvas.paste(rgba, mask=rgba.getchannel('A'))
        return canvas
    if img.mode != 'RGB':
        return img.convert('RGB')
    return img


def inspect_image(source: Path, max_bytes: int):
    size = source.stat().st_size
    if size <= 0:
        raise ValueError(f'Empty image file: {source.name}')
    if size > max_bytes:
        raise ValueError(f'Image exceeds max allowed size ({max_bytes} bytes): {source.name}')

    with Image.open(source) as raw:
        fmt = (raw.format or '').upper()
        if fmt not in ALLOWED_FORMATS:
            raise ValueError(f'Unsupported image format {fmt or "unknown"} for {source.name}')
        animated = is_animated(raw)
        if animated:
            n_frames = int(getattr(raw, 'n_frames', 1))
            width, height = raw.size
            assert_pixel_budget(width, height, source.name)
            for index in range(n_frames):
                raw.seek(index)
                assert_pixel_budget(raw.width, raw.height, source.name)
                raw.load()
        else:
            assert_pixel_budget(raw.width, raw.height, source.name)
            transposed = ImageOps.exif_transpose(raw)
            width, height = transposed.size
            assert_pixel_budget(width, height, source.name)
            transposed.load()
            if transposed is not raw:
                transposed.close()
    return {
        'format': fmt,
        'ext': ALLOWED_FORMATS[fmt],
        'width': int(width),
        'height': int(height),
        'animated': animated,
        'bytes': int(size),
        'sha256': sha256_file(source),
    }


def sanitize_animated(raw: Image.Image, fmt: str, output: Path, source_name: str):
    expected_frames = int(getattr(raw, 'n_frames', 1))
    loop = raw.info.get('loop', 0)
    frames = []
    durations = []
    disposals = []
    for index in range(expected_frames):
        raw.seek(index)
        assert_pixel_budget(raw.width, raw.height, source_name)
        raw.load()
        durations.append(int(raw.info.get('duration', 100)))
        if 'disposal' in raw.info:
            disposals.append(raw.info['disposal'])
        clean = raw.copy()
        for key in SENSITIVE_INFO_KEYS:
            clean.info.pop(key, None)
        frames.append(clean)
    if len(frames) != expected_frames:
        raise ValueError(f'Failed to extract all frames from animated {fmt}: {source_name}')

    fd, tmp_name = tempfile.mkstemp(prefix='.sanitize-', suffix=ALLOWED_FORMATS[fmt], dir=output.parent)
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        if fmt == 'GIF':
            save_kwargs = {
                'format': 'GIF',
                'save_all': True,
                'append_images': frames[1:],
                'duration': durations,
                'loop': loop,
            }
            if len(disposals) == len(frames):
                save_kwargs['disposal'] = disposals
            frames[0].save(tmp_path, **save_kwargs)
        elif fmt == 'WEBP':
            frames[0].save(
                tmp_path,
                format='WEBP',
                save_all=True,
                append_images=frames[1:],
                duration=durations,
                loop=loop,
                quality=90,
            )
        elif fmt == 'PNG':
            frames[0].save(
                tmp_path,
                format='PNG',
                save_all=True,
                append_images=frames[1:],
                duration=durations,
                loop=loop,
                pnginfo=PngInfo(),
            )
        else:
            raise ValueError(f'Cannot safely strip metadata from animated {fmt}: {source_name}')

        with Image.open(tmp_path) as verified:
            if not is_animated(verified) or int(getattr(verified, 'n_frames', 1)) != expected_frames:
                raise ValueError(f'Animated frame count mismatch after sanitizing {source_name}')
            if has_sensitive_metadata(verified, tmp_path):
                raise ValueError(f'Metadata remained after sanitizing animated {source_name}')
        os.replace(tmp_path, output)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    finally:
        for frame in frames:
            frame.close()


def sanitize_original(source: Path, output: Path, max_bytes: int):
    size = source.stat().st_size
    if size <= 0:
        raise ValueError(f'Empty image file: {source.name}')
    if size > max_bytes:
        raise ValueError(f'Image exceeds max allowed size ({max_bytes} bytes): {source.name}')

    with Image.open(source) as raw:
        fmt = (raw.format or '').upper()
        if fmt not in ALLOWED_FORMATS:
            raise ValueError(f'Unsupported image format {fmt or "unknown"} for {source.name}')
        assert_pixel_budget(raw.width, raw.height, source.name)
        animated = is_animated(raw)
        output.parent.mkdir(parents=True, exist_ok=True)
        if animated:
            width, height = raw.size
            # Always decode every frame so truncated trailing frames fail, AND inspect container/frame metadata.
            n_frames = int(getattr(raw, 'n_frames', 1))
            for index in range(n_frames):
                raw.seek(index)
                assert_pixel_budget(raw.width, raw.height, source.name)
                raw.load()
            raw.seek(0)
            needs_strip = has_sensitive_metadata(raw, source)
            if needs_strip:
                sanitize_animated(raw, fmt, output, source.name)
            elif source.resolve() != output.resolve():
                shutil.copyfile(source, output)
        else:
            orientation = raw.getexif().get(274, 1) if raw.getexif() else 1
            raw.load()
            needs_strip = has_sensitive_metadata(raw, source) or orientation != 1
            if not needs_strip:
                width, height = raw.size
                if source.resolve() != output.resolve():
                    shutil.copyfile(source, output)
            else:
                img = ImageOps.exif_transpose(raw)
                for key in SENSITIVE_INFO_KEYS:
                    img.info.pop(key, None)
                width, height = img.size
                assert_pixel_budget(width, height, source.name)
                save_kwargs = {}
                icc = raw.info.get('icc_profile')
                if icc:
                    save_kwargs['icc_profile'] = icc
                fd, tmp_name = tempfile.mkstemp(prefix='.sanitize-', suffix=ALLOWED_FORMATS[fmt], dir=output.parent)
                os.close(fd)
                tmp_path = Path(tmp_name)
                try:
                    if fmt == 'JPEG':
                        to_rgb_for_jpeg(img).save(tmp_path, format='JPEG', quality=92, optimize=True, **save_kwargs)
                    elif fmt == 'PNG':
                        img.save(tmp_path, format='PNG', optimize=True, pnginfo=PngInfo(), **save_kwargs)
                    elif fmt == 'WEBP':
                        img.save(tmp_path, format='WEBP', quality=90, **save_kwargs)
                    else:
                        img.save(tmp_path, format='GIF')
                    with Image.open(tmp_path) as verified:
                        if has_sensitive_metadata(verified, tmp_path):
                            raise ValueError(f'Metadata remained after sanitizing {source.name}')
                    os.replace(tmp_path, output)
                except Exception:
                    tmp_path.unlink(missing_ok=True)
                    raise
                finally:
                    if img is not raw:
                        img.close()

    out_bytes = output.stat().st_size
    if out_bytes > max_bytes:
        raise ValueError(f'Sanitized image exceeds max allowed size ({max_bytes} bytes): {source.name}')
    return {
        'format': fmt,
        'ext': ALLOWED_FORMATS[fmt],
        'width': int(width),
        'height': int(height),
        'animated': animated,
        'bytes': int(out_bytes),
        'sha256': sha256_file(output),
    }


def build_preview(source: Path, preview: Path, min_preview_bytes: int, max_dimension: int):
    if source.resolve() == preview.resolve():
        raise ValueError('Image preview must not overwrite the original.')
    source_bytes = source.stat().st_size
    with Image.open(source) as raw:
        fmt = (raw.format or '').upper()
        if fmt not in ALLOWED_FORMATS:
            raise ValueError(f'Unsupported image format {fmt or "unknown"} for {source.name}')
        assert_pixel_budget(raw.width, raw.height, source.name)
        animated = is_animated(raw)
        if animated or source_bytes <= min_preview_bytes:
            preview.unlink(missing_ok=True)
            return None
        img = ImageOps.exif_transpose(raw)
        try:
            rgb = to_rgb_for_jpeg(img)
            if max(rgb.size) > max_dimension:
                rgb.thumbnail((max_dimension, max_dimension), Image.Resampling.LANCZOS)
            preview.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(prefix='.preview-', suffix='.jpg', dir=preview.parent)
            os.close(fd)
            tmp_path = Path(tmp_name)
            try:
                rgb.save(tmp_path, format='JPEG', quality=85, optimize=True, progressive=True)
                preview_bytes = tmp_path.stat().st_size
                if preview_bytes >= source_bytes:
                    tmp_path.unlink(missing_ok=True)
                    preview.unlink(missing_ok=True)
                    return None
                os.replace(tmp_path, preview)
                return {
                    'thumbnail': preview.name,
                    'thumbnailWidth': int(rgb.width),
                    'thumbnailHeight': int(rgb.height),
                    'thumbnailBytes': int(preview_bytes),
                    'thumbnailSha256': sha256_file(preview),
                }
            except Exception:
                tmp_path.unlink(missing_ok=True)
                raise
        finally:
            if img is not raw:
                img.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest='command', required=True)

    inspect_cmd = subparsers.add_parser('inspect')
    inspect_cmd.add_argument('source', type=Path)
    inspect_cmd.add_argument('--max-bytes', type=int, default=DEFAULT_MAX_BYTES)

    process_cmd = subparsers.add_parser('process')
    process_cmd.add_argument('source', type=Path)
    process_cmd.add_argument('--output', type=Path, required=True)
    process_cmd.add_argument('--preview', type=Path, default=None)
    process_cmd.add_argument('--min-preview-bytes', type=int, default=DEFAULT_MIN_PREVIEW_BYTES)
    process_cmd.add_argument('--max-dimension', type=int, default=DEFAULT_MAX_PREVIEW_DIMENSION)
    process_cmd.add_argument('--max-bytes', type=int, default=DEFAULT_MAX_BYTES)

    args = parser.parse_args()
    try:
        if args.command == 'inspect':
            result = inspect_image(args.source, args.max_bytes)
        else:
            info = sanitize_original(args.source, args.output, args.max_bytes)
            preview_info = None
            if args.preview is not None:
                preview_info = build_preview(
                    args.output,
                    args.preview,
                    args.min_preview_bytes,
                    args.max_dimension,
                )
            result = {**info, **(preview_info or {})}
    except Exception as error:
        sys.stderr.write(f'{error}\n')
        raise SystemExit(1) from error

    sys.stdout.write(json.dumps(result) + '\n')


if __name__ == '__main__':
    main()
