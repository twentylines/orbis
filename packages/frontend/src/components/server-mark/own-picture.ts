const largest = 64 * 1024;

const encoded = (canvas: HTMLCanvasElement, type: string) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.88));

async function read(file: File) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } catch {
    throw new Error('This file is not a picture.');
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Small enough to be kept on every paired server, with its transparent parts. */
export async function ownPicture(file: File) {
  const image = await read(file);
  const width = image.naturalWidth || 160;
  const height = image.naturalHeight || 160;
  for (const side of [160, 128, 96, 64]) {
    const scale = side / Math.max(width, height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) break;
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = (await encoded(canvas, 'image/webp')) ?? (await encoded(canvas, 'image/png'));
    if (blob && blob.size <= largest) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
    }
  }
  throw new Error('This picture could not be used.');
}
