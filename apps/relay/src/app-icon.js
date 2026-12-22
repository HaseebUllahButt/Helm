import { randomUUID } from 'node:crypto';
import { db } from './db.js';

// One public icon set per Helm home. Save all sizes together so a failed
// upload cannot leave the install prompt and the home screen out of sync.
db.exec(`CREATE TABLE IF NOT EXISTS app_icon (
  network TEXT PRIMARY KEY, version TEXT NOT NULL, images TEXT NOT NULL
)`);
const read = db.prepare('SELECT version, images FROM app_icon WHERE network=?');
const write = db.prepare('INSERT OR REPLACE INTO app_icon VALUES (?, ?, ?)');
const clear = db.prepare('DELETE FROM app_icon WHERE network=?');
const sizes = { 'icon-180.png': 180, 'icon-192.png': 192, 'icon-512.png': 512, 'icon-maskable-512.png': 512 };
const signature = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

export function appIconRequest(network, method, body, reply) {
  if (method === 'DELETE') clear.run(network);
  if (method === 'POST') {
    const images = {};
    for (const [name, size] of Object.entries(sizes)) {
      const image = typeof body?.[name] === 'string' ? Buffer.from(body[name], 'base64') : Buffer.alloc(0);
      if (image.length < 33 || !image.subarray(0, 16).equals(signature)
        || image.readUInt32BE(16) !== size || image.readUInt32BE(20) !== size) {
        return reply(400, { error: 'Choose another picture and try again.' });
      }
      images[name] = image.toString('base64');
    }
    write.run(network, randomUUID(), JSON.stringify(images));
  }
  const row = read.get(network);
  return reply(200, { preview: row ? JSON.parse(row.images)['icon-192.png'] : null });
}

export function appIconFile(network, path, original) {
  const name = path.slice(1);
  if (!network || (name !== 'manifest.webmanifest' && !Object.hasOwn(sizes, name))) return null;
  const row = read.get(network);
  if (!row) return null;
  if (name !== 'manifest.webmanifest') return Buffer.from(JSON.parse(row.images)[name], 'base64');
  const manifest = JSON.parse(original);
  // Keep the manifest URL and installed app identity stable. A new image
  // URL tells Android that the icon has changed, even on a second upload.
  manifest.icons = manifest.icons.filter(icon => icon.type === 'image/png').map(icon => ({
    ...icon, src: icon.src.split('?')[0] + '?v=' + row.version,
  }));
  return Buffer.from(JSON.stringify(manifest));
}
