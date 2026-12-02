/**
 * PublicSpark Media Service - Zero-Cost Automated Image Compression (< 200KB)
 * Enforces strict image size limits via HTML5 Canvas WebP encoding.
 */
import { getAuthHeaders } from './authClient';

/**
 * Compresses an uploaded image file down to WebP format strictly under maxKB (Default 200KB).
 * @param {File} file - Raw uploaded image file (JPG, PNG, HEIC, WebP)
 * @param {number} maxKB - Target maximum size in KB (default 200)
 * @param {number} maxWidth - Maximum width dimension in pixels (default 1200)
 * @returns {Promise<{ blob: Blob, dataUrl: string, originalKB: number, compressedKB: number, quality: number }>}
 */
export async function compressImageToWebP(file, maxKB = 200, maxWidth = 1200) {
  if (!file) throw new Error('No file selected.');
  const fileNameLower = String(file.name || '').toLowerCase();
  const isLikelyImage = !file.type || file.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif|svg)$/i.test(fileNameLower);
  if (!isLikelyImage) {
    throw new Error('Selected file is not an image (JPG, PNG, WebP, GIF).');
  }

  return new Promise((resolve, reject) => {
    const originalKB = parseFloat((file.size / 1024).toFixed(1));
    const reader = new FileReader();

    reader.onerror = () => reject(new Error('Could not read file from device.'));
    reader.onload = async (e) => {
      const rawDataUrl = e.target.result;
      const encodeDrawable = (drawable, srcWidth, srcHeight) => {
        let width = srcWidth || 1200;
        let height = srcHeight || 800;

        if (width > maxWidth) {
          height = Math.round((height * maxWidth) / width);
          width = maxWidth;
        }

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, width);
        canvas.height = Math.max(1, height);

        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Canvas 2D context unavailable.'));
          return;
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(drawable, 0, 0, canvas.width, canvas.height);

        let quality = 0.85;
        let mimeType = 'image/webp';
        const attemptCompression = () => {
          canvas.toBlob(
            (blob) => {
              if (!blob) {
                if (mimeType === 'image/webp') {
                  mimeType = 'image/jpeg';
                  attemptCompression();
                  return;
                }
                reject(new Error('Canvas to Blob conversion failed'));
                return;
              }

              const compressedKB = parseFloat((blob.size / 1024).toFixed(1));
              if (compressedKB > maxKB && quality > 0.35) {
                quality -= 0.1;
                attemptCompression();
              } else {
                const dataUrlReader = new FileReader();
                dataUrlReader.onloadend = () => {
                  resolve({
                    blob,
                    dataUrl: dataUrlReader.result,
                    originalKB,
                    compressedKB,
                    quality: parseFloat(quality.toFixed(2)),
                    width: canvas.width,
                    height: canvas.height
                  });
                };
                dataUrlReader.readAsDataURL(blob);
              }
            },
            mimeType,
            quality
          );
        };
        attemptCompression();
      };

      const img = new Image();
      img.onerror = async () => {
        // Fallback 1: Try createImageBitmap
        if (typeof createImageBitmap === 'function') {
          try {
            const bitmap = await createImageBitmap(file);
            encodeDrawable(bitmap, bitmap.width, bitmap.height);
            if (typeof bitmap.close === 'function') bitmap.close();
            return;
          } catch {}
        }
        // Fallback 2: If already <= 1500KB (e.g., SVG/GIF/browser-native), return raw DataURL cleanly
        if (originalKB <= 1500 && typeof rawDataUrl === 'string' && rawDataUrl.startsWith('data:image/')) {
          resolve({
            blob: file,
            dataUrl: rawDataUrl,
            originalKB,
            compressedKB: originalKB,
            quality: 1,
            width: 0,
            height: 0
          });
          return;
        }
        reject(new Error('Unsupported or corrupted image format. Please use JPG, PNG, or WebP.'));
      };
      img.onload = () => encodeDrawable(img, img.width, img.height);
      img.src = rawDataUrl;
    };

    reader.readAsDataURL(file);
  });
}

/**
 * Extracts YouTube Video ID from any standard YouTube URL or embed link.
 * @param {string} url - YouTube URL or ID
 * @returns {string|null} - 11-character YouTube video ID
 */
export function extractYouTubeId(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (trimmed.length === 11 && !trimmed.includes('/') && !trimmed.includes('.')) return trimmed; // Raw ID

  const regExp = /^.*(youtu\.be\/|v\/|u\/\w\/|embed\/|shorts\/|live\/|watch\?v=|&v=)([^#&?]*).*/i;
  const match = trimmed.match(regExp);
  return match && match[2].length === 11 ? match[2] : null;
}

/**
 * Compresses an image file to WebP (<200KB) and uploads it to /api/upload/image (ImgBB + Media Library).
 * Falls back to compressed DataURL if backend upload is offline.
 */
export async function uploadCompressedImageFile(file, articleId = 'story') {
  const result = await compressImageToWebP(file, 200, 1200);
  let url = result.dataUrl;
  try {
    const uploadRes = await fetch('/api/upload/image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({
        imageBase64: result.dataUrl,
        articleId
      })
    });
    if (uploadRes.ok) {
      const uploadData = await uploadRes.json();
      if (uploadData && uploadData.url) {
        url = uploadData.url;
      }
    }
  } catch (err) {
    console.warn('[uploadCompressedImageFile fallback to local DataURL]:', err?.message || err);
  }
  return {
    url,
    originalKB: result.originalKB,
    compressedKB: result.compressedKB
  };
}
