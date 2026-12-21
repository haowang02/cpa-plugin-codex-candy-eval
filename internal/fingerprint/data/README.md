# Dubias

The plugin embeds the offline scoring core and reference data from
[Ikaleio/dubias](https://github.com/Ikaleio/dubias) under the MIT license.
The `revision` in [models.json](models.json) identifies the upstream commit.
Each detection record stores the SHA-256 of `shared_detector.bin`.

To update from a local clone, run from the plugin root

```sh
scripts/update-fingerprint.sh /path/to/dubias <commit>
go test -race ./...
```

The script reads the same Git revision for the Go scorer, license, detector,
challenge suite, model metadata and all non-strict SDK conformance cases.
It preserves model order and response counts. The generated Go files only
change the SDK package name and add a notice. The plugin loads the embedded
bank directly from memory and handles sampling, retries and history locally.
