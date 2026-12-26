import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export const MEDIA_PIPELINE_VERSION = 2;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MIN_PREVIEW_BYTES = 150 * 1024;
export const MAX_PREVIEW_DIMENSION = 1280;

const imageTool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'image_tool.py');

function runImageTool(args) {
  try {
    const output = execFileSync('python3', [imageTool, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return JSON.parse(output);
  } catch (error) {
    const detail = error.stderr?.toString('utf8').trim() || error.message;
    throw new Error(`Image processing failed: ${detail}`);
  }
}

export function inspectImage(sourcePath, {maxBytes = MAX_IMAGE_BYTES} = {}) {
  return runImageTool(['inspect', sourcePath, '--max-bytes', String(maxBytes)]);
}

export function processImage(sourcePath, outputPath, previewPath = null, {
  minPreviewBytes = MIN_PREVIEW_BYTES,
  maxDimension = MAX_PREVIEW_DIMENSION,
  maxBytes = MAX_IMAGE_BYTES,
} = {}) {
  const args = [
    'process',
    sourcePath,
    '--output', outputPath,
    '--min-preview-bytes', String(minPreviewBytes),
    '--max-dimension', String(maxDimension),
    '--max-bytes', String(maxBytes),
  ];
  if (previewPath) args.push('--preview', previewPath);
  return runImageTool(args);
}

export function prepareImage(sourcePath, previewPath) {
  const result = processImage(sourcePath, sourcePath, previewPath);
  const media = {width: result.width, height: result.height};
  if (result.thumbnail) {
    media.thumbnail = result.thumbnail;
    media.thumbnailWidth = result.thumbnailWidth;
    media.thumbnailHeight = result.thumbnailHeight;
  }
  return media;
}
