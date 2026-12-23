import { rollup } from 'rollup';
import buildConfigs from '../rollup.config.mjs';
import fs from 'node:fs/promises';

let circularWarnings = 0;
let development;

try {
  if (process.argv[2] === '--dev') {
    const { prepareDevBuild } = await import('./figma-dev.mjs');
    development = await prepareDevBuild(process.argv.slice(3));
  }
  const outputDir = process.argv[2] === '--output' ? process.argv[3] : undefined;
  for (const config of buildConfigs({ development, outputDir })) {
    const bundle = await rollup({
      ...config,
      onwarn(warning, warn) {
        if (warning.code === 'CIRCULAR_DEPENDENCY') {
          circularWarnings += 1;
          return;
        }
        warn(warning);
      },
    });
    await bundle.write(config.output);
    await bundle.close();
  }
  if (development) console.log(JSON.stringify(await development.writePanel()));
  if (circularWarnings > 0) {
    console.log(`Build completed (${circularWarnings} circular warnings from Svelte internals suppressed).`);
  } else {
    console.log('Build completed.');
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (development) await fs.rm(development.staging, { recursive: true, force: true });
  // @rollup/plugin-typescript can leave TypeScript FSWatcher handles behind in
  // one-shot mode. All bundles are closed and written at this point.
  process.exit(process.exitCode || 0);
}
