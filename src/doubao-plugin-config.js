export const DEFAULT_PLUGIN_ID = 'YOUR_FIGMA_PLUGIN_ID';
export const PLUGIN_ID = DEFAULT_PLUGIN_ID;
export const CONNECTOR_PORT = 4322;
export const MAC_INSTALLER = '';
export const DEV_SETUP = null;

export function resolvePluginId(env = process.env) {
  const value = typeof env?.VIZZIE_PLUGIN_ID === 'string' ? env.VIZZIE_PLUGIN_ID.trim() : '';
  if (value && !/^[A-Za-z0-9._-]{1,128}$/.test(value)) {
    throw Error('VIZZIE_PLUGIN_ID 格式无效，仅支持 1–128 位字母、数字、点、下划线或连字符。');
  }
  return value || DEFAULT_PLUGIN_ID;
}

export function resolvePrivatePluginApi(env = process.env) {
  return env?.VIZZIE_ENABLE_PRIVATE_PLUGIN_API === '1' || env?.VIZZIE_ENABLE_PRIVATE_PLUGIN_API === 'true';
}
