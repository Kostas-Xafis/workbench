# Optional Blood usage scanner

The scanner reads local transcript files for the first load of Usage. Workbench keeps the pricing, deduplication and incremental accounting in TypeScript. The normal Bun reader also handles the entire batch if the optional scanner fails.

## Run locally

Tested with Blood 0.0.28 and Clang 21 on Linux. From this directory, with those tools on PATH, run the following in a terminal.

```sh
blood test --release
mkdir -p ../../dist
blood build --release -o ../../dist/usage-scan
export WB_USAGE_HELPER="$(cd ../../dist && pwd)/usage-scan"
```

Start the Workbench server or desktop app from the same shell for this setting to take effect. Use only a trusted binary. The scanner can read session logs. Unset `WB_USAGE_HELPER` and restart the process to use only Bun.

## Local protocol

Standard input is a JSON array with one object per file. Each object has a `path`, a byte `offset`, the total snapshot `size` in bytes and a `kind` of `claude`, `codex` or `index`.

Standard output contains one JSON pair per line, in file order. A pair `[i, "text"]` carries a candidate line for file index `i` (starting at zero). Claude assistant records may have large content fields replaced with null. Branch-only lines keep just the regex captures. The final pair for each file, `[i, byteCount]`, counts all complete lines from the offset through the last newline, including skipped lines and the newline bytes themselves. Any incomplete tail stays pending. The pipe can contain private text and should never be logged.

The scanner reads in 256 KiB blocks. It rejects requests larger than 4 MiB, lines or encoded records larger than 16 MiB, non-regular files, final symlinks, short reads and ambiguous decoding. Accept a batch only after all completion records arrive and the child exits successfully. Keep the candidate filters in sync with `src/usage.ts` and `src/codex-usage.ts`.
