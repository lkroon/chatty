import { BadRequestException } from '@nestjs/common';
import * as sharp from 'sharp';
import {
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_TOTAL_IMAGE_BYTES,
} from '@contracts/chat';
import {
  ChatRequestAbortedError,
  validateChatRequest,
} from './chat-request-validation';

let pngDataUrl: string;
let jpegDataUrl: string;
let webpDataUrl: string;

async function makeDataUrl(format: 'jpeg' | 'png' | 'webp'): Promise<string> {
  const bytes = await sharp({
    create: {
      width: 2,
      height: 2,
      channels: 3,
      background: { r: 255, g: 0, b: 0 },
    },
  })
    [format]()
    .toBuffer();
  return `data:image/${format};base64,${bytes.toString('base64')}`;
}

function validate(body: unknown) {
  return validateChatRequest(
    body,
    (model) => model === 'vision' || model === 'text-only',
    (model) => model === 'vision',
  );
}

async function expectRejection(body: unknown, message: string): Promise<void> {
  try {
    await validate(body);
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toContain(message);
    return;
  }
  throw new Error('expected request validation to reject');
}

describe('validateChatRequest', () => {
  beforeAll(async () => {
    pngDataUrl = await makeDataUrl('png');
    jpegDataUrl = await makeDataUrl('jpeg');
    webpDataUrl = await makeDataUrl('webp');
  });

  it('accepts real JPEG, PNG, and WebP images, including image-only prompts', async () => {
    for (const image of [pngDataUrl, jpegDataUrl, webpDataUrl]) {
      expect(
        await validate({ model: 'vision', content: '', images: [image] }),
      ).toEqual({
        model: 'vision',
        content: '',
        images: [image],
      });
    }
  });

  it('keeps text-only requests unchanged', async () => {
    expect(await validate({ model: 'text-only', content: 'hello' })).toEqual({
      model: 'text-only',
      content: 'hello',
    });
  });

  it('preserves requestId with images and rejects a malformed requestId', async () => {
    const requestId = '123e4567-e89b-42d3-a456-426614174000';
    expect(
      await validate({
        model: 'vision',
        content: '',
        requestId,
        images: [pngDataUrl],
      }),
    ).toEqual({
      model: 'vision',
      content: '',
      requestId,
      images: [pngDataUrl],
    });
    await expectRejection(
      { model: 'vision', content: 'hello', requestId: 'not-a-uuid' },
      'requestId must be a UUID',
    );
  });

  it('rejects a blank prompt without images', async () => {
    await expectRejection(
      { model: 'vision', content: '  ' },
      'content or at least one image is required',
    );
  });

  it('rejects more than three images', async () => {
    await expectRejection(
      {
        model: 'vision',
        content: '',
        images: [pngDataUrl, pngDataUrl, pngDataUrl, pngDataUrl],
      },
      'at most 3 images may be attached',
    );
  });

  it('rejects remote URLs and malformed base64', async () => {
    await expectRejection(
      {
        model: 'vision',
        content: '',
        images: ['https://example.com/image.png'],
      },
      'each image must be a base64 JPEG, PNG, or WebP data URL',
    );
    await expectRejection(
      {
        model: 'vision',
        content: '',
        images: ['data:image/png;base64,not-base64'],
      },
      'each image must be a base64 JPEG, PNG, or WebP data URL',
    );
  });

  it('rejects bytes that do not match the declared image format', async () => {
    const dataUrl = `data:image/png;base64,${Buffer.from('not a png').toString('base64')}`;
    await expectRejection(
      { model: 'vision', content: '', images: [dataUrl] },
      'image content does not match its declared format',
    );
  });

  it('rejects truncated signatures for every supported format', async () => {
    const truncated = [
      `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff]).toString('base64')}`,
      `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')}`,
      `data:image/webp;base64,${Buffer.from('RIFF\x04\x00\x00\x00WEBP', 'binary').toString('base64')}`,
    ];
    for (const image of truncated) {
      await expectRejection(
        { model: 'vision', content: '', images: [image] },
        'image could not be decoded as its declared format',
      );
    }
  });

  it('rejects multi-page images instead of validating only their first frame', async () => {
    const pixels = Buffer.alloc(2 * 4 * 3);
    for (let i = 0; i < 12; i += 1) {
      pixels[i] = i % 3 === 0 ? 255 : 0;
    }
    for (let i = 12; i < 24; i += 1) {
      pixels[i] = i % 3 === 1 ? 255 : 0;
    }
    const bytes = await sharp(pixels, {
      raw: { width: 2, height: 4, channels: 3, pageHeight: 2 },
      animated: true,
    })
      .webp()
      .toBuffer();
    expect((await sharp(bytes).metadata()).pages).toBe(2);
    const dataUrl = `data:image/webp;base64,${bytes.toString('base64')}`;

    await expectRejection(
      { model: 'vision', content: '', images: [dataUrl] },
      'image could not be decoded as its declared format',
    );
  });

  it('enforces per-image and aggregate decoded byte limits', async () => {
    const oversized = Buffer.alloc(MAX_CHAT_IMAGE_BYTES + 1);
    oversized[0] = 0xff;
    oversized[1] = 0xd8;
    oversized[2] = 0xff;
    const oversizedUrl = `data:image/jpeg;base64,${oversized.toString('base64')}`;
    await expectRejection(
      { model: 'vision', content: '', images: [oversizedUrl] },
      'each image must be at most 5 MB',
    );

    const size = Math.floor(MAX_CHAT_TOTAL_IMAGE_BYTES / 3) + 1;
    const largePng = Buffer.alloc(size);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(
      largePng,
    );
    const largePngUrl = `data:image/png;base64,${largePng.toString('base64')}`;
    await expectRejection(
      {
        model: 'vision',
        content: '',
        images: [largePngUrl, largePngUrl, largePngUrl],
      },
      'images must be at most 10 MB in total',
    );
  });

  it('rejects images above the pixel budget', async () => {
    const bytes = await sharp({
      create: {
        width: 5000,
        height: 4000,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
      },
    })
      .png()
      .toBuffer();
    const dataUrl = `data:image/png;base64,${bytes.toString('base64')}`;
    await expectRejection(
      { model: 'vision', content: '', images: [dataUrl] },
      'image could not be decoded as its declared format',
    );
  });

  it('stops validation when the client disconnects', async () => {
    const controller = new AbortController();
    controller.abort();
    try {
      await validateChatRequest(
        { model: 'vision', content: '', images: [pngDataUrl] },
        () => true,
        () => true,
        controller.signal,
      );
    } catch (error) {
      expect(error).toBeInstanceOf(ChatRequestAbortedError);
      return;
    }
    throw new Error('expected aborted validation to reject');
  });

  it('rejects images for an unsupported model with a clear error', async () => {
    await expectRejection(
      { model: 'text-only', content: '', images: [pngDataUrl] },
      'Images are not supported by text-only. Remove the images or choose a compatible model.',
    );
  });
});
