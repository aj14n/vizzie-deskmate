import { createHash } from 'node:crypto';
import JSZip from 'jszip';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

export function zipFiles(files) {
  const zip = new JSZip();
  for (const [name, bytes] of Object.entries(files)) {
    zip.file(name, bytes, {
      createFolders: false,
      date: new Date('2000-01-01T00:00:00Z'),
      unixPermissions: name.endsWith('.command') ? 0o100755 : 0o100644,
    });
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', platform: 'UNIX' });
}
