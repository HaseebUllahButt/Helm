import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptImages, acceptAttachments, saveUploads } from '../packages/connect/src/session-attachments.js';

test('picture bytes determine the delivered MIME type even when the sender labels them incorrectly', () => {
  const data = 'iVBORw0KGgo='; // PNG signature
  const sent = { filename: 'photo.jpg', mime: 'image/jpeg', data };
  const expected = { filename: 'photo.jpg', mime: 'image/png', data };
  assert.deepEqual(acceptImages([sent]), [expected]);
  assert.deepEqual(acceptAttachments([sent]), { images: [expected], files: [] });
  assert.deepEqual(sent, { filename: 'photo.jpg', mime: 'image/jpeg', data });
});

test('unsupported image bytes are not accepted just because the declared type is supported', () => {
  const data = Buffer.from('....ftypavif').toString('base64');
  assert.throws(() => acceptImages([{ mime: 'image/png', filename: 'photo.png', data }]), {
    code: 'image_type', deliveryNotSent: true,
  });
});

test('pictures with unsupported file types are refused before delivery', () => {
  assert.throws(() => acceptImages([{ mime: 'image/heic', filename: 'photo.heic', data: 'AAAA' }]), {
    code: 'image_type', deliveryNotSent: true,
  });
});

test('a file with the wrong picture header is refused before delivery', () => {
  assert.throws(() => acceptImages([{ mime: 'image/png', filename: 'photo.png', data: 'aGVsbG8=' }]), {
    code: 'image_type', deliveryNotSent: true,
  });
});

test('files with the same saved name retain their own bytes', t => {
  const root = mkdtempSync(join(tmpdir(), 'helm-attachment-names-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = ['report.txt', 'report.txt', '../report.txt', '.report.txt'].map((filename, index) => ({
    filename, data: Buffer.from(`Document ${index + 1}`).toString('base64'),
  }));
  const prompt = saveUploads('chat', files, root);
  const paths = [...prompt.matchAll(/^\[File: .*\]: (".*")$/gm)].map(match => JSON.parse(match[1]));
  assert.equal(new Set(paths).size, files.length);
  assert.deepEqual(paths.map(path => readFileSync(path, 'utf8')), ['Document 1', 'Document 2', 'Document 3', 'Document 4']);
});
