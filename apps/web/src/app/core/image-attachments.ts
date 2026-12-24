import { MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGE_DIMENSION } from '@contracts';
import type { ChatImageAttachment } from './chat-message';

interface LoadedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}

export function imageDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) {
    return Number.POSITIVE_INFINITY;
  }
  const base64 = dataUrl.slice(comma + 1);
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

async function loadWithBitmap(file: File): Promise<LoadedImage | null> {
  if (typeof createImageBitmap !== 'function') {
    return null;
  }
  try {
    const bitmap = await createImageBitmap(file);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => bitmap.close(),
    };
  } catch {
    return null;
  }
}

async function loadWithImageElement(file: File): Promise<LoadedImage> {
  const url = URL.createObjectURL(file);
  const image = new Image();
  try {
    image.src = url;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) {
      throw new Error('empty image');
    }
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      cleanup: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

export async function fileToChatImage(file: File): Promise<ChatImageAttachment> {
  let loaded = await loadWithBitmap(file);
  if (!loaded) {
    try {
      loaded = await loadWithImageElement(file);
    } catch {
      throw new Error('Could not read this image. Choose a JPEG, PNG, or WebP file.');
    }
  }

  let dataUrl = '';
  try {
    const scale = Math.min(1, MAX_CHAT_IMAGE_DIMENSION / Math.max(loaded.width, loaded.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(loaded.width * scale));
    canvas.height = Math.max(1, Math.round(loaded.height * scale));
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('canvas unavailable');
    }
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(loaded.source, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.85, 0.7, 0.55]) {
      dataUrl = canvas.toDataURL('image/jpeg', quality);
      if (imageDataUrlBytes(dataUrl) <= MAX_CHAT_IMAGE_BYTES) {
        break;
      }
    }
  } catch {
    throw new Error('Could not process this image. Choose a JPEG, PNG, or WebP file.');
  } finally {
    loaded.cleanup();
  }

  if (!/^data:image\/(?:jpeg|png|webp);base64,/.test(dataUrl)) {
    throw new Error('Could not process this image. Choose a JPEG, PNG, or WebP file.');
  }
  if (imageDataUrlBytes(dataUrl) > MAX_CHAT_IMAGE_BYTES) {
    throw new Error('Each image must be at most 5 MB after compression.');
  }
  return { dataUrl, name: file.name || 'image' };
}
