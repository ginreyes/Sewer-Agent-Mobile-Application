import jsQR from 'jsqr';

// jsQR is bundled: it used to load from a CDN, so underground with no signal
// every scan failed as "No Sewer AI QR found".

// A 12 MP camera photo is ~48 MB of pixels on the canvas; a QR code reads
// just as well at this size.
const MAX_SIDE = 1280;

export function decodeQRFromImageData(imageData, width, height) {
  return jsQR(imageData, width, height, { inversionAttempts: 'dontInvert' });
}

export function decodeQRFromImageSource(src, canvasRef) {
  return new Promise((resolve) => {
    const canvas = canvasRef?.current;
    const ctx = canvas?.getContext('2d');
    if (!ctx) {
      resolve(null);
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const idata = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = decodeQRFromImageData(idata.data, idata.width, idata.height);
      resolve(code ? code.data : null);
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}
