import type { Message } from "../shared/types.js";
import type { ToolResultImage } from "../tools/base.js";

export const IMAGE_BLOCK_ESTIMATE_TOKENS = 1_600;
export type ImageInputPolicy = "openai-auto-original";

type Dimensions = [width: number, height: number];
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const MAX_JPEG_HEADER_BYTES = 64 * 1024;
const dimensionsByImage = new WeakMap<ToolResultImage, Dimensions | null>();

function jpegDimensions(header: Buffer): Dimensions | undefined {
  if (header.readUInt16BE(0) !== 0xffd8) return;
  for (let offset = 2; offset + 9 < header.length;) {
    if (header[offset++] !== 0xff) return;
    while (header[offset] === 0xff) offset++;
    if (offset + 8 >= header.length) return;
    const marker = header[offset++];
    if (marker === 0xda || marker === 0xd9) return;
    const length = header.readUInt16BE(offset);
    if (length < 2 || offset + length > header.length) return;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) return;
      return [header.readUInt16BE(offset + 5), header.readUInt16BE(offset + 3)];
    }
    offset += length;
  }
}

function readDimensions(image: ToolResultImage): Dimensions | undefined {
  const { data, mediaType } = image;
  if (typeof data !== "string") return;
  // Read only bounded headers, without decoding pixels or fetching URLs.
  const prefix = mediaType === "image/jpeg" ? Math.ceil(MAX_JPEG_HEADER_BYTES / 3) * 4 : 40;
  const header = Buffer.from(data.slice(0, prefix), "base64");
  if (mediaType === "image/jpeg" && header.length >= 12) return jpegDimensions(header);
  if (mediaType === "image/png" && header.length >= 24 && header.subarray(0, 16).equals(PNG_SIGNATURE)) {
    return [header.readUInt32BE(16), header.readUInt32BE(20)];
  }
  if (mediaType === "image/gif" && header.length >= 10 && /^(GIF87a|GIF89a)$/.test(header.toString("ascii", 0, 6))) {
    return [header.readUInt16LE(6), header.readUInt16LE(8)];
  }
  if (mediaType !== "image/webp" || header.length < 30
    || header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 12) !== "WEBP") return;
  const kind = header.toString("ascii", 12, 16);
  if (kind === "VP8X") return [1 + header.readUIntLE(24, 3), 1 + header.readUIntLE(27, 3)];
  if (kind === "VP8L" && header[20] === 0x2f) {
    const bits = header.readUInt32LE(21);
    return [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)];
  }
  if (kind === "VP8 " && header[23] === 0x9d && header[24] === 1 && header[25] === 0x2a) {
    return [header.readUInt16LE(26) & 0x3fff, header.readUInt16LE(28) & 0x3fff];
  }
}

export function estimateImageInputTokens(image: ToolResultImage, policy?: ImageInputPolicy): number {
  if (policy !== "openai-auto-original") return IMAGE_BLOCK_ESTIMATE_TOKENS;
  let dimensions = dimensionsByImage.get(image);
  if (dimensions === undefined) {
    dimensions = readDimensions(image) ?? null;
    dimensionsByImage.set(image, dimensions);
  }
  if (!dimensions?.[0] || !dimensions[1]) return IMAGE_BLOCK_ESTIMATE_TOKENS;
  // OpenAI's documented auto/original policy for the enabled model family.
  const scale = Math.min(1, 65_535 / Math.max(...dimensions));
  const patches = dimensions.reduce((count, edge) => count * Math.ceil(Math.max(1, Math.round(edge * scale)) / 32), 1);
  return patches > 30_000 ? Infinity : Math.ceil(patches * 1.2);
}

/** Keep the planning estimate finite for inputs the candidate must reject.
 * The admission check owns the hard limit; folding cannot resize an image. */
export function estimateImageContextTokens(image: ToolResultImage, policy?: ImageInputPolicy): number {
  const tokens = estimateImageInputTokens(image, policy);
  return Number.isFinite(tokens) ? tokens : IMAGE_BLOCK_ESTIMATE_TOKENS;
}

export function imageInputTokenAdjustment(messages: readonly Message[], policy: ImageInputPolicy): number {
  let adjustment = 0;
  for (const message of messages) {
    for (const block of message.content) {
      const images = block.type === "image" ? [block] : block.type === "tool_result" ? block.images ?? [] : [];
      for (const image of images) adjustment += estimateImageInputTokens(image, policy) - IMAGE_BLOCK_ESTIMATE_TOKENS;
    }
  }
  return adjustment;
}

export type ToolImageAdmission = (images: readonly ToolResultImage[], commit?: boolean) => number | undefined;

export function createToolImageAdmission(routes: { remainingTokens: number; policy?: ImageInputPolicy }[]): ToolImageAdmission {
  return (images, commit) => {
    const costs = routes.map(route => images.reduce((sum, image) => sum + estimateImageInputTokens(image, route.policy), 0));
    const fitting = costs.filter((cost, index) => cost <= routes[index].remainingTokens);
    if (!fitting.length) return undefined;
    if (commit) routes.forEach((route, index) => { route.remainingTokens -= costs[index]; });
    return Math.max(...fitting);
  };
}
