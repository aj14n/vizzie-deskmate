import JSZip from 'jszip';
import { isVersion } from './doubao-updates.js';
import { migrationFiles, launchers } from 'virtual:doubao-migration-files';

export async function downloadMigrationHelper(version, {selectArchive = false, repair, approval} = {}) {
  if (version !== 'latest' && !isVersion(version)) throw Error('请刷新后重新获取更新助手。');
  const windows = /Windows/i.test(navigator.userAgent);
  const action = approval ? '授权设计同桌' : repair ? '修复设计同桌连接器' : '更新设计同桌连接器';
  const filename = action + (windows ? '.cmd' : '.command');
  const archive = new JSZip();
  for (const [name, content] of Object.entries(migrationFiles)) archive.file(name, content);
  archive.file('target.json', JSON.stringify({ version, selectArchive, repair, approval }));
  archive.file(filename, windows ? launchers.windows.replace(/\r?\n/g, '\r\n') : launchers.mac, { unixPermissions: 0o100755 });
  const blob = await archive.generateAsync({ type: 'blob', platform: 'UNIX', compression: 'DEFLATE' });
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = approval || repair ? action + '.zip' : '设计同桌-连接器更新助手-' + version + '.zip';
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 60000);
  return filename;
}
