const MAX_DIMENSION = 2048;
/** On a slow link: still sharp enough to read a screen, about a quarter of the bytes. */
const SLOW_DIMENSION = 1280, SLOW_QUALITY = 0.62;
const MIN_DIMENSION = 256;
const MAX_BYTES = 4 * 1024 * 1024;
const QUALITIES = [0.82, 0.72, 0.62, 0.52, 0.42];
const MIME = 'image/jpeg';

/**
 * What the file picker offers. Deliberately `image/*` rather than a list of
 * types: a phone's camera roll is full of HEIC, and naming four MIME types
 * here would grey those photos out in the picker before the browser ever
 * got the chance to say whether it can decode one.
 */
export const IMAGE_ACCEPT = 'image/*';

const IMAGE_EXTENSIONS = /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif|tiff?)$/i;

/**
 * Is this worth handing to the decoder?
 *
 * The old test was a set of four MIME types, which rejected two things it
 * should not have. A file picked on Android or dropped from some apps
 * arrives with `type: ''`, and an iPhone photo arrives as `image/heic` -
 * both were told to "use a JPG, PNG, WebP, or GIF image" while being
 * exactly that. The browser is the only honest authority on what it can
 * decode, so anything image-shaped is offered to it and a real failure is
 * reported from there.
 */
export function looksLikeImage(file: File): boolean {
  const type = (file.type || '').toLowerCase();
  if (type.startsWith('image/')) return true;
  return !type && IMAGE_EXTENSIONS.test(file.name || '');
}

/** Some clipboard sources expose file items without populating files. */
export function clipboardFiles(clipboard: DataTransfer | null): File[] {
  const files = Array.from(clipboard?.files ?? []);
  if (files.length) return files;
  return Array.from(clipboard?.items ?? [])
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((file): file is File => !!file);
}

/**
 * The files a paste is about. Spreadsheets and documents put a picture of
 * the copied text beside the text: then the text is what was copied. A file
 * manager puts the name or path of each file there: then the files are.
 */
export function pastedFiles(clipboard: DataTransfer | null): File[] {
  const files = clipboardFiles(clipboard);
  const lines = (files.length ? clipboard?.getData?.('text/plain') ?? '' : '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const names = (line: string) => {
    let path = line;
    try { path = decodeURIComponent(line); } catch { /* not an address */ }
    return files.some((file) => file.name && (path === file.name || /^(file:|\/|~|[a-z]:\\|\\\\)/i.test(path) && path.split(/[\\/]/).pop() === file.name));
  };
  return lines.every(names) ? files : [];
}

/** An attachment that goes to the model as a picture, not as a saved file. */
export const isImageAttachment = (a: { mime: string }) => a.mime.startsWith('image/');

/**
 * Give each added picture its "[Image #N]" number from where it really
 * landed. Two quick pastes both counted the pictures from before either
 * one, and both became "[Image #1]".
 */
export function numbered<T extends { mime: string }>(added: T[], before: number): (T & { imageNumber?: number })[] {
  let n = before;
  return added.map((a) => isImageAttachment(a) ? { ...a, imageNumber: ++n } : a);
}

const MAX_FILE_BYTES = 20 * 1024 * 1024;

/**
 * Any other file - a PDF, a spreadsheet, notes - is sent as it is and saved
 * on the agent's machine for it to read. Its preview is its name.
 */
export async function prepareFile(file: File): Promise<{ name: string; mime: string; data: string; url: string }> {
  if (!file.size) throw new Error('The file is empty.');
  if (file.size > MAX_FILE_BYTES) throw new Error(`The file is ${(file.size / 1024 / 1024).toFixed(1)} MB. The limit is 20 MB.`);
  const url = await dataUrl(file);
  const comma = url.indexOf(',');
  if (comma < 0) throw new Error('Helm cannot read the file.');
  const mime = (file.type || 'application/octet-stream').toLowerCase();
  // A file that only looks like an image by its type still goes as a file.
  return { name: file.name || 'file', mime: mime.startsWith('image/') ? 'application/octet-stream' : mime, data: url.slice(comma + 1), url: '' };
}

/** A picture is compressed for the model; anything else goes as a file. */
export const prepareAttachment = (file: File, slow = false) => looksLikeImage(file) ? prepareImage(file, slow) : prepareFile(file);

export interface PreparedImage {
  name: string;
  mime: typeof MIME;
  data: string;
  url: string;
}

/** What a decoded image is, whichever route decoded it. */
type Decoded = { source: CanvasImageSource; width: number; height: number };

function cannotDecode(file: File): Error {
  // HEIC is the one that actually bites: it is what an iPhone shoots by
  // default, and only Safari decodes it. Saying so beats "could not decode
  // it", which reads like the file is broken when it is not.
  const heic = /hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name || '');
  return new Error(heic
    ? 'This browser cannot read HEIC photos. Send a JPEG photo.'
    : 'The browser cannot read the image.');
}

/**
 * Decode a picked file.
 *
 * `createImageBitmap` first, and not only because it is tidier than juggling
 * an object URL's lifetime: the app is served under a CSP, and an `img-src`
 * without `blob:` makes `new Image()` on an object URL fail for *every*
 * photo, with an error that blames the file. (It did. That is fixed in the
 * relay's headers too, but a decoder that never needs the permission cannot
 * be broken by it again.) It also applies EXIF orientation, so a picture
 * taken in portrait does not arrive on its side.
 *
 * The `<img>` route stays as the fallback for anything without it.
 */
async function loadImage(file: File): Promise<Decoded> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      if (bitmap.width && bitmap.height) {
        return { source: bitmap, width: bitmap.width, height: bitmap.height };
      }
    } catch { /* fall through and try the old way */ }
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      if (!image.naturalWidth || !image.naturalHeight) {
        reject(new Error('The image has no valid width or height.'));
        return;
      }
      resolve({ source: image, width: image.naturalWidth, height: image.naturalHeight });
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(cannotDecode(file));
    };
    image.src = url;
  });
}

function encode(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('The browser cannot save the image.'));
        return;
      }
      if (blob.type !== MIME) {
        reject(new Error('The browser cannot save JPEG images.'));
        return;
      }
      resolve(blob);
    }, MIME, quality);
  });
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Helm cannot read the file.'));
    reader.readAsDataURL(blob);
  });
}

function compressedName(name: string): string {
  const stem = name.replace(/\.[^.]*$/, '') || 'image';
  return `${stem}.jpg`;
}

/**
 * Decode and re-encode an image locally. There is deliberately no original
 * file fallback: a caller either gets a compressed JPEG or an error.
 */
export async function prepareImage(file: File, slow = false): Promise<PreparedImage> {
  if (!looksLikeImage(file)) throw new Error('This file is not an image.');
  if (!file.size) throw new Error('The file is empty.');

  const image = await loadImage(file);
  const sourceWidth = image.width;
  const sourceHeight = image.height;
  const longest = Math.max(sourceWidth, sourceHeight);
  let maxDimension = Math.min(slow ? SLOW_DIMENSION : MAX_DIMENSION, Math.max(longest, MIN_DIMENSION));

  let blob: Blob | undefined;
  try {
    // Reducing dimensions as needed makes the size bound reliable even for
    // very detailed camera photos. Every candidate is newly encoded as JPEG.
    while (!blob && maxDimension >= MIN_DIMENSION) {
      const scale = Math.min(1, maxDimension / longest);
      const width = Math.max(1, Math.round(sourceWidth * scale));
      const height = Math.max(1, Math.round(sourceHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      try {
        const context = canvas.getContext('2d');
        if (!context) throw new Error('The browser cannot prepare the image.');

        // JPEG has no alpha channel. A white background keeps transparent PNGs
        // readable instead of turning their transparent areas black.
        context.fillStyle = '#fff';
        context.fillRect(0, 0, width, height);
        // An animated GIF gives up its first frame here, which is what the
        // model would have looked at anyway.
        context.drawImage(image.source, 0, 0, width, height);

        for (const quality of slow ? QUALITIES.filter(q => q <= SLOW_QUALITY) : QUALITIES) {
          const candidate = await encode(canvas, quality);
          if (candidate.size <= MAX_BYTES) {
            blob = candidate;
            break;
          }
        }
      } finally {
        // Safari frees a canvas's pixels late and caps their total. Let go
        // of them now, not when the page next collects garbage.
        canvas.width = 0;
        canvas.height = 0;
      }
      maxDimension = Math.floor(maxDimension * 0.8);
    }
  } finally {
    // An ImageBitmap holds decoded pixels until it is closed, which on a phone
    // with four photos queued is real memory - also when a step above failed.
    if (typeof ImageBitmap !== 'undefined' && image.source instanceof ImageBitmap) {
      image.source.close();
    }
  }

  if (!blob) throw new Error('Helm cannot make the image smaller than 4 MB.');

  const url = await dataUrl(blob);
  const comma = url.indexOf(',');
  if (comma < 0) throw new Error('The smaller image has an invalid address.');
  return {
    name: compressedName(file.name),
    mime: MIME,
    data: url.slice(comma + 1),
    url,
  };
}
