export const MAX_AVATAR_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_AVATAR_OUTPUT_BYTES = 200_000;
const MAX_AVATAR_SIDE = 512;
const OUTPUT_FORMATS = [
  {type:'image/webp', extension:'webp'},
  {type:'image/jpeg', extension:'jpg'},
  {type:'image/png', extension:'png'}
];

export function avatarInputType(file) {
  const type = file.type.toLowerCase();
  if (OUTPUT_FORMATS.some((format) => format.type === type)) return 'standard';
  if (/^image\/(heic|heif)(-sequence)?$/.test(type)) return 'heif';
  if (type && type !== 'application/octet-stream') return null;
  if (/\.(heic|heif)$/i.test(file.name)) return 'heif';
  return /\.(jpe?g|png|webp)$/i.test(file.name) ? 'standard' : null;
}

async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, {imageOrientation:'from-image'});
      return {image:bitmap, width:bitmap.width, height:bitmap.height, release:() => bitmap.close()};
    } catch {
      // The browser's image element may support formats its bitmap decoder rejects.
    }
  }

  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = url;
    });
    return {image, width:image.naturalWidth, height:image.naturalHeight, release:() => URL.revokeObjectURL(url)};
  } catch {
    URL.revokeObjectURL(url);
    throw Object.assign(new Error('Image decoding failed'), {code:'avatar_decode_failed'});
  }
}

function encode(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve,type,quality))
    .catch(() => null);
}

export async function prepareAvatar(file) {
  const decoded = await decodeImage(file);
  const canvas = document.createElement('canvas');
  try {
    const context = canvas.getContext('2d');
    const longestSide = Math.max(decoded.width,decoded.height);
    if (!context || !longestSide) throw new Error('Image canvas unavailable');

    for (const {type,extension} of OUTPUT_FORMATS) {
      const qualities = type === 'image/png' ? [undefined] : [0.9,0.82,0.74,0.66,0.58];
      let side = Math.min(longestSide,MAX_AVATAR_SIDE);
      while (side >= 1) {
        const scale = side / longestSide;
        canvas.width = Math.max(1,Math.round(decoded.width * scale));
        canvas.height = Math.max(1,Math.round(decoded.height * scale));
        context.imageSmoothingQuality = 'high';
        if (type === 'image/jpeg') {
          context.fillStyle = '#fff';
          context.fillRect(0,0,canvas.width,canvas.height);
        }
        context.drawImage(decoded.image,0,0,canvas.width,canvas.height);

        let supported = true;
        for (const quality of qualities) {
          const blob = await encode(canvas,type,quality);
          // Unsupported encoders may return PNG even when another format was requested.
          if (!blob || blob.type !== type || !blob.size) {
            supported = false;
            break;
          }
          if (blob.size <= MAX_AVATAR_OUTPUT_BYTES) return {blob,extension};
        }

        if (!supported) break;
        side = Math.floor(side * 0.8);
      }
    }
    throw new Error('Avatar encoding failed');
  } finally {
    decoded.release();
    canvas.width = canvas.height = 0;
  }
}
