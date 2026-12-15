# Monitor parallel Figma tasks locally

Use `scripts/watch-parallel.py` with Python 3.10+ and an isolated development connector. It reads chat events, panel acknowledgements and connector timing logs, and checks the local health endpoint. It has no installation step and ships outside the connector archive.

## Set up a run

Create a private directory outside the checkout. Save a `config.json` there using your own test values. This example shows one task. Add a second task under a different name to measure overlap.

```json
{
  "source": "/absolute/path/to/test-data/chats/account-directory",
  "port": 4332,
  "since": 1700000000000,
  "tasks": {
    "first": {
      "chats": ["00000000-0000-0000-0000-000000000001"],
      "file": "0123456789ab",
      "page": "1:2",
      "master": "1:3",
      "model": "test-model",
      "effort": "high"
    }
  }
}
```

- Set `source` to the directory containing the test chat JSON files. Use the connector port and set `since` to the run start in Unix milliseconds, at or before the first message.
- Match by full chat IDs (the file names without extensions) or by a `prompts` array of hashes of trimmed first messages. Use a distinct first message per task for hash matching. A task can include several attempts.
- For `file`, hash the Figma file key. Both hash fields use the first 12 lowercase hex digits of SHA-256 over UTF-8. To calculate one without putting the input in shell history, run `python3 -c 'import getpass,hashlib; print(hashlib.sha256(getpass.getpass().strip().encode()).hexdigest()[:12])'`.
- Use the expected page ID, selected component ID, model ID and effort for each task. Keep the configuration, reports and source files private. The reports include local node IDs, timing and shortened identifiers. Timing records cover the entire isolated connector account during the run.

## Collect and inspect

Run these commands from the repository root in separate terminals, with `RUN` set to the same private directory.

```sh
python3 scripts/watch-parallel.py "$RUN" watch
```

```sh
python3 scripts/watch-parallel.py "$RUN" check
```

The watcher samples every ten seconds. Use `status` to print the latest report without appending a checkpoint, or `once` for a single capture while the watcher is stopped. Create `$RUN/STOP` to end the watcher. Use a fresh directory for each run.

Review `latest.json`, `checks.ndjson`, `samples.ndjson`, `timing.ndjson` and the per-chat event indexes together. The overlap count measures samples with different tasks running. Compare actual timestamps for elapsed time. Acknowledgements confirm receipt by the panel. Inspect the visible response and live editable layers before accepting a run. A late receipt may resolve a previously unknown write. Check the live page before retrying it.

Run the collector tests with `python3 test/watch_parallel_test.py`.
