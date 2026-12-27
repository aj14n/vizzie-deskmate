export function diagnosis({ version, panelVersion, platform = navigator.platform }) {
  const os = /^Win/i.test(platform) ? 'Windows' : /Mac/i.test(platform) ? 'macOS' : '未知';
  const connector = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version) ? version : '未知';
  const panel = /^(?:Ver\.)?\d{1,5}$/.test(panelVersion) ? panelVersion : '未知';
  return `平台 ${os}\n插件 ${panel}\n连接器 ${connector}\n环节 本机连接\n类别 本机不可达`;
}

export async function copyInstruction(text) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return; }
  } catch { /* Embedded Figma panels may require the document clipboard path. */ }
  const previous = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.setAttribute('aria-hidden','true');
  field.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
  document.body.appendChild(field);
  try {
    field.select();
    if (!document.execCommand('copy')) throw Error();
  } finally { field.remove(); previous?.focus?.({preventScroll:true}); }
}
