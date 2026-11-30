export const MAX_AVATAR_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_AVATAR_OUTPUT_BYTES = 200_000;
const MAX_AVATAR_SIDE = 512;

function encodeWebP(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob?.type === 'image/webp' && blob.size > 0) resolve(blob);
      else reject(new Error('WebP encoding failed'));
    }, 'image/webp', quality);
  });
}

export async function prepareAvatar(file) {
  const bitmap = await createImageBitmap(file, {imageOrientation:'from-image'});
  const canvas = document.createElement('canvas');
  try {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    const longestSide = Math.max(bitmap.width, bitmap.height);
    let side = Math.min(longestSide, MAX_AVATAR_SIDE);

    while (side >= 1) {
      const scale = side / longestSide;
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

      for (const quality of [0.9, 0.82, 0.74, 0.66, 0.58]) {
        const blob = await encodeWebP(canvas, quality);
        if (blob.size <= MAX_AVATAR_OUTPUT_BYTES) return blob;
      }

      side = Math.floor(side * 0.8);
    }
    throw new Error('WebP size limit exceeded');
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}
