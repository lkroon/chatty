import { fileToChatImage, imageDataUrlBytes } from './image-attachments';

async function canvasFile(width: number, height: number): Promise<File> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#ff0000';
  context.fillRect(0, 0, width, height);
  const blob = await new Promise<Blob>((resolve) => {
    canvas.toBlob((value) => resolve(value!), 'image/png');
  });
  return new File([blob], 'photo.png', { type: 'image/png' });
}

async function imageDimensions(dataUrl: string): Promise<{ width: number; height: number }> {
  const image = new Image();
  image.src = dataUrl;
  await image.decode();
  return { width: image.naturalWidth, height: image.naturalHeight };
}

describe('image attachments', () => {
  it('calculates decoded data URL bytes', () => {
    expect(imageDataUrlBytes('data:image/png;base64,AAAA')).toBe(3);
    expect(imageDataUrlBytes('data:image/png;base64,AAA=')).toBe(2);
  });

  it('downscales large images without upscaling small images', async () => {
    const large = await fileToChatImage(await canvasFile(2300, 1000));
    expect(large.dataUrl).toMatch(/^data:image\/jpeg;base64,/);
    expect(await imageDimensions(large.dataUrl)).toEqual({ width: 2048, height: 890 });

    const small = await fileToChatImage(await canvasFile(40, 20));
    expect(await imageDimensions(small.dataUrl)).toEqual({ width: 40, height: 20 });
  });

  it('rejects an undecodable camera format with an actionable error', async () => {
    const file = new File(['not an image'], 'photo.heic', { type: 'image/heic' });
    await expectAsync(fileToChatImage(file)).toBeRejectedWithError(
      /Choose a JPEG, PNG, or WebP file/,
    );
  });
});
