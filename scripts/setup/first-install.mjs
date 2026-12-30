import path from 'node:path';
import { parseArgs } from 'node:util';
let publicUpdateFailure, VERSION;

let phase = 'configuration';
let step = 'configuration';

try {
  const { values } = parseArgs({
    options: {
      agent: { type: 'boolean' },
      'setup-challenge': { type: 'string' },
      'expires-at': { type: 'string' },
      mode: { type: 'string' },
      manifest: { type: 'string' },
      archive: { type: 'string' },
      'node-archive': { type: 'string' },
      local: { type: 'boolean' },
      development: { type: 'boolean' },
    },
  });
  const setup = {
    challenge: values['setup-challenge'],
    expiresAt: Number(values['expires-at']),
    mode: values.mode,
  };
  const development = !!values.development;
  phase = setup.mode;
  // No static application imports. A damaged local dependency graph must be
  // able to request a clean download without logging stack traces or paths.
  const [issues, version, { readRecord, systemRoot }, { runPreparation }] = await Promise.all([
    import('../../bridge/doubao-update-issues.js'),
    import('../../bridge/doubao-version.js'),
    import('../doubao-files.mjs'),
    import('../install-doubao.mjs'),
  ]).catch((error) => {
    if (values.local && setup.mode !== 'authorize') error.download = true;
    throw error;
  });
  publicUpdateFailure = issues.publicUpdateFailure;
  VERSION = version.VERSION;
  const base = development ? process.env.VIZZIE_INSTALL_ROOT : systemRoot;
  if (
    !values.agent ||
    (development &&
      (!path.isAbsolute(base) ||
        base === systemRoot ||
        process.env.VIZZIE_DOUBAO_PORT !== '4332' ||
        process.env.VIZZIE_DOUBAO_SERVICE_LABEL !== 'com.vizzie.deskmate.doubao.dev-4332'))
  ) {
    throw Error('安装参数无效。');
  }
  const result = await runPreparation({
    base,
    setup,
    development,
    onStep: (value) => { step = value; },
    onWaiting: (error) => console.error(publicUpdateFailure(error).userMessage),
    target: development
      ? {
          data: process.env.VIZZIE_DOUBAO_DATA,
          port: Number(process.env.VIZZIE_DOUBAO_PORT),
          label: process.env.VIZZIE_DOUBAO_SERVICE_LABEL,
          binary: process.env.VIZZIE_DOUBAO_BIN,
        }
      : undefined,
    local: values.local,
    catalog: values.manifest && (await readRecord(values.manifest)),
    archive: values.archive,
    nodeArchive: values['node-archive'],
  });
  console.log(JSON.stringify(result));
} catch (error) {
  if (error.download) process.exitCode = 42;
  else {
    const { issue, userMessage } = publicUpdateFailure?.(error) || {
      issue: 'package_invalid',
      userMessage: '无法读取本机程序，请在设计同桌中重新准备。',
    };
    const mode = ['setup', 'repair', 'authorize'].includes(phase) ? phase : 'configuration';
    console.log(
      JSON.stringify({
        approved: false,
        platform: process.platform,
        version: VERSION,
        phase: mode,
        step,
        issue,
        error: userMessage,
      })
    );
    process.exitCode = 1;
  }
}
