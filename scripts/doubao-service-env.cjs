const { Console } = require('node:console');
const { createWriteStream, readFileSync, realpathSync } = require('node:fs');
const path = require('node:path');

// Task Scheduler runs Node directly, with this preloader in the same process.
const { root, binary, port, environmentPath } = JSON.parse(
  readFileSync(path.join(__dirname, 'start-bridge.json'), 'utf8')
);
if (!path.isAbsolute(root) || path.relative(__dirname, realpathSync(root)) ||
    !path.isAbsolute(binary) || !Number.isInteger(port) || port < 1024 || port > 65535 ||
    typeof environmentPath !== 'string') {
  throw Error('后台服务配置无效。');
}
Object.assign(process.env, {
  PATH: environmentPath,
  VIZZIE_DOUBAO_DATA: root,
  VIZZIE_DOUBAO_BIN: binary,
  VIZZIE_DOUBAO_PORT: String(port),
});
delete process.env.VIZZIE_SKILL_PACKAGE;
globalThis.console = new Console({
  stdout: createWriteStream(path.join(root, 'service.log'), { flags:'a', mode:0o600 }),
  stderr: createWriteStream(path.join(root, 'service-error.log'), { flags:'a', mode:0o600 }),
});
