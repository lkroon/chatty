import { BadRequestException } from '@nestjs/common';
import * as sharp from 'sharp';
import {
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGE_COUNT,
  MAX_CHAT_IMAGE_PIXELS,
  MAX_CHAT_TOTAL_IMAGE_BYTES,
  type ChatRequest,
} from '@contracts/chat';

const MAX_CONTENT_LENGTH = 32_000;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATA_URL_PATTERN =
  /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

interface DecodedImage {
  bytes: Buffer;
  mimeType: string;
}

export class ChatRequestAbortedError extends Error {}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ChatRequestAbortedError();
  }
}

function decodeImage(value: unknown): DecodedImage {
  const match =
    typeof value === 'string' ? value.match(DATA_URL_PATTERN) : null;
  if (!match) {
    throw new BadRequestException(
      'each image must be a base64 JPEG, PNG, or WebP data URL',
    );
  }

  const base64 = match[2];
  if (base64.length % 4 !== 0) {
    throw new BadRequestException('image base64 data is malformed');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length === 0 || bytes.toString('base64') !== base64) {
    throw new BadRequestException('image base64 data is malformed');
  }
  if (bytes.length > MAX_CHAT_IMAGE_BYTES) {
    throw new BadRequestException('each image must be at most 5 MB');
  }

  const mimeType = match[1];
  const matchesFormat =
    mimeType === 'image/jpeg'
      ? bytes.length >= 3 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[2] === 0xff
      : mimeType === 'image/png'
        ? bytes.length >= 8 &&
          bytes
            .subarray(0, 8)
            .equals(
              Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            )
        : bytes.length >= 12 &&
          bytes.toString('ascii', 0, 4) === 'RIFF' &&
          bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!matchesFormat) {
    throw new BadRequestException(
      'image content does not match its declared format',
    );
  }
  return { bytes, mimeType };
}

async function validateEncodedImage(image: DecodedImage): Promise<void> {
  try {
    const metadata = await sharp(image.bytes, {
      limitInputPixels: MAX_CHAT_IMAGE_PIXELS,
    }).metadata();
    const expectedFormat =
      image.mimeType === 'image/jpeg'
        ? 'jpeg'
        : image.mimeType === 'image/png'
          ? 'png'
          : 'webp';
    if (
      metadata.format !== expectedFormat ||
      (metadata.pages ?? 1) !== 1 ||
      !metadata.width ||
      !metadata.height ||
      metadata.width * metadata.height > MAX_CHAT_IMAGE_PIXELS
    ) {
      throw new Error('invalid image metadata');
    }
    await sharp(image.bytes, {
      limitInputPixels: MAX_CHAT_IMAGE_PIXELS,
    })
      .raw()
      .toBuffer();
  } catch {
    throw new BadRequestException(
      'image could not be decoded as its declared format',
    );
  }
}

async function validateImages(
  value: unknown,
  signal?: AbortSignal,
): Promise<string[]> {
  throwIfAborted(signal);
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new BadRequestException('images must be an array');
  }
  if (value.length > MAX_CHAT_IMAGE_COUNT) {
    throw new BadRequestException('at most 3 images may be attached');
  }

  const decoded = value.map((image) => decodeImage(image));
  const totalBytes = decoded.reduce(
    (total, image) => total + image.bytes.length,
    0,
  );
  if (totalBytes > MAX_CHAT_TOTAL_IMAGE_BYTES) {
    throw new BadRequestException('images must be at most 10 MB in total');
  }
  for (const image of decoded) {
    throwIfAborted(signal);
    await validateEncodedImage(image);
    throwIfAborted(signal);
  }
  return value as string[];
}

export async function validateChatRequest(
  body: unknown,
  isKnownModel: (model: string) => boolean,
  isImageCapable: (model: string) => boolean,
  signal?: AbortSignal,
): Promise<ChatRequest> {
  throwIfAborted(signal);
  if (!body || typeof body !== 'object') {
    throw new BadRequestException('request body must be an object');
  }
  const request = body as Record<string, unknown>;
  if (typeof request.content !== 'string') {
    throw new BadRequestException('content must be a string');
  }
  if (request.content.length > MAX_CONTENT_LENGTH) {
    throw new BadRequestException(
      `content must be at most ${MAX_CONTENT_LENGTH} characters`,
    );
  }
  if (typeof request.model !== 'string' || !isKnownModel(request.model)) {
    throw new BadRequestException('unknown model');
  }
  if (
    request.conversationId !== undefined &&
    (typeof request.conversationId !== 'string' ||
      !UUID_PATTERN.test(request.conversationId))
  ) {
    throw new BadRequestException('conversationId must be a UUID');
  }

  if (
    request.requestId !== undefined &&
    (typeof request.requestId !== 'string' ||
      !UUID_PATTERN.test(request.requestId))
  ) {
    throw new BadRequestException('requestId must be a UUID');
  }

  if (
    Array.isArray(request.images) &&
    request.images.length > 0 &&
    !isImageCapable(request.model)
  ) {
    throw new BadRequestException(
      `Images are not supported by ${request.model}. Remove the images or choose a compatible model.`,
    );
  }
  const images = await validateImages(request.images, signal);
  throwIfAborted(signal);
  if (!request.content.trim() && images.length === 0) {
    throw new BadRequestException('content or at least one image is required');
  }

  return {
    model: request.model,
    content: request.content,
    ...(request.conversationId !== undefined
      ? { conversationId: request.conversationId as string }
      : {}),
    ...(request.requestId !== undefined
      ? { requestId: request.requestId as string }
      : {}),
    ...(images.length > 0 ? { images } : {}),
  };
}
