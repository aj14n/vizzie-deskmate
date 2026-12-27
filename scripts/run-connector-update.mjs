import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readUpdate, recordUpdate } from '../bridge/doubao-connector-update.js';
import { publicUpdateFailure, updateFailure } from '../bridge/doubao-update-issues.js';
import { confirmConnectorRelease, validateCatalog } from '../bridge/doubao-update-proof.js';
import { activateInstallation, sameInstallation } from './doubao-activation.mjs';
import { readRecord, samePath } from './doubao-files.mjs';
import { inspectInstallation, withServiceLock } from './doubao-service.js';
import { candidateCli, prepareCandidate } from './install-doubao.mjs';
import { selfTest } from './setup/prepared-runtime.mjs';

export async function runUpdate(
  base,
  root,
  id,
  {
    prepare = prepareCandidate,
    prepareCli = candidateCli,
    preflight = selfTest,
    activate = activateInstallation,
    confirm = confirmConnectorRelease,
    inspect = inspectInstallation,
  } = {}
) {
  const request = readUpdate(root);
  if (request.id !== id || !['preparing', 'installing'].includes(request.phase)) return;
  const record = (changes) => recordUpdate(root, id, changes);
  const heartbeat = setInterval(() => {
    try {
      record({});
    } catch {
      clearInterval(heartbeat);
    }
  }, 10000);
  heartbeat.unref();
  const { catalog, cliOnly, stage } = request;
  try {
    validateCatalog(catalog);
    const marker = path.join(base, 'installation.json');
    const installed = await readRecord(marker);
    if (
      !installed?.managed ||
      !(await samePath(installed.data, root)) ||
      !(await samePath(path.dirname(path.dirname(installed.release)), base))
    )
      throw updateFailure('repair');
    await withServiceLock(installed.port, async (guard) => {
      record({});
      if ((await readRecord(marker))?.activationId !== installed.activationId)
        throw updateFailure('interrupted');
      const { registration, running } = await inspect(base, installed, { automatic: true });
      if (!running) throw updateFailure('interrupted');
      if (registration.environmentPath) process.env.PATH = registration.environmentPath;
      const preparing = stage === 'prepare';
      // A CLI update has no connector candidate. Reuse the live installation
      // under the service lock, even if an older worker saved a stale copy.
      const { previous, ...current } = installed;
      let next = cliOnly ? { ...current, activationId: randomUUID() } : request.candidate;
      if (!next && preparing) {
        next = await prepare(base, installed, catalog);
        // The CLI download can fail independently of the verified connector.
        record({ candidate: next });
      } else if (!preparing || !cliOnly) {
        if (
          (!preparing && stage !== 'switch') ||
          (!cliOnly && (next?.version !== catalog.version || !sameInstallation(next, installed))) ||
          !(await samePath(path.dirname(next.release), path.join(base, 'versions')))
        )
          throw updateFailure('repair');
        try {
          await preflight(next);
        } catch (error) {
          record({ candidate: null });
          throw error;
        }
      }
      const cli = await prepareCli(base, next);
      if (preparing) {
        record({ phase: 'waiting', candidate: cliOnly ? undefined : next });
        return;
      }
      const proof = async () => {
        await confirm(catalog);
        record({}); // A superseded worker cannot take a lease.
      };
      await activate({
        base, previous: installed, next, guard, cli, cliOnly,
        automatic: true, confirm: proof,
        preflight: async () => {},
      });
      record({ phase: 'done', issue: null, candidate: null });
    });
  } catch (error) {
    if (readUpdate(root).id !== id) return;
    const { issue } = publicUpdateFailure(error);
    if (
      stage === 'switch' &&
      ['active_tasks', 'cli_busy', 'cli_unknown', 'network'].includes(issue)
    ) {
      record({
        phase: 'waiting',
        issue,
        retryAt: Date.now() + (issue === 'active_tasks' ? 0 : 30000),
      });
    } else record({ phase: 'failed', issue });
  } finally {
    clearInterval(heartbeat);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runUpdate(...process.argv.slice(2)).catch(() => {
    process.exitCode = 1;
  });
}
