import { readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Image } from "../../src/index.ts";

const MAX_IMAGES = 5;
const MAX_IMAGE_BYTES = 5_000_000;
const IMAGE_PATH = /"([^"\n]+\.(?:png|jpe?g|webp|gif))"|'([^'\n]+\.(?:png|jpe?g|webp|gif))'|([^\s"']+\.(?:png|jpe?g|webp|gif))(?=[\s?!,.;:)]|$)/gi;
const NETWORK_PATH = /^[\\/]{2}/;

export interface Attached {
  images: Image[];
  names: string[];
  refused: string[];
}

export function attachedImages(question: string, folders: readonly string[]): Attached {
  const attached: Attached = { images: [], names: [], refused: [] };
  const typed = new Set([...question.matchAll(IMAGE_PATH)].map(([, double, single, bare]) => double ?? single ?? bare ?? ""));
  for (const path of typed) {
    const file = NETWORK_PATH.test(path) ? undefined : folders.map((folder) => resolve(folder, path)).find(isFile);
    if (!file) continue;
    const image = attached.images.length < MAX_IMAGES ? imageIn(file) : null;
    if (image) {
      attached.images.push(image);
      attached.names.push(basename(file));
    } else {
      attached.refused.push(basename(file));
    }
  }
  return attached;
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

function imageIn(path: string): Image | null {
  if (statSync(path).size > MAX_IMAGE_BYTES) return null;
  const bytes = readFileSync(path);
  const mediaType = mediaTypeOf(bytes);
  return mediaType ? { mediaType, data: bytes.toString("base64") } : null;
}

function mediaTypeOf(bytes: Buffer): string | null {
  const start = bytes.toString("latin1", 0, 12);
  if (start.startsWith("\u0089PNG\r\n\u001a\n")) return "image/png";
  if (start.startsWith("\u00ff\u00d8\u00ff")) return "image/jpeg";
  if (start.startsWith("GIF8")) return "image/gif";
  if (start.startsWith("RIFF") && start.endsWith("WEBP")) return "image/webp";
  return null;
}
