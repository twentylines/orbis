import { parentPort, workerData } from 'node:worker_threads';
import { selectWallpaperColours } from '@runtipi/common/schemas/wallpaper-palette';
import jpeg from 'jpeg-js';

const { width, height, data } = jpeg.decode(workerData, { tolerantDecoding: false, maxResolutionInMP: 5, maxMemoryUsageInMB: 128 });
if (width < 1920 || height >= width) {
  parentPort.postMessage(null);
} else {
  const pixels = new Uint8Array(96 * 96 * 4);
  for (let y = 0; y < 96; y++) {
    for (let x = 0; x < 96; x++) {
      const offset = (Math.floor((y * height) / 96) * width + Math.floor((x * width) / 96)) * 4;
      pixels.set(data.subarray(offset, offset + 4), (y * 96 + x) * 4);
    }
  }
  const picture = jpeg.encode({ width, height, data }, 90).data;
  parentPort.postMessage({ picture, colours: selectWallpaperColours(pixels) });
}
