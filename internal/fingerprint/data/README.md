# Dubias

The scoring code and embedded data are pinned to
[Ikaleio/dubias at dbd87fdc](https://github.com/Ikaleio/dubias/tree/dbd87fdc57e20a7f4409e54f24009154968ee680)
under the MIT license. The plugin embeds the license in its management page.
Each detection record stores the detector binary's SHA-256.

- `shared_detector.bin` and `enrollment-suite.json` come from upstream `data/`.
- `models.json` contains the metadata used by the detector. Generate it from the same
  commit as the binary, preserving the model order and response counts:

  ```sh
  jq '{built_at, models: [.models[] | {id, display_name, family, family_name, response_count}]}' \
    data/unified_bank.json > models.json
  ```

Generate `../testdata/analyze.json` from the same checkout. Keep the fields used
by the plugin, which omits the default `scored` decision and the display name
when there is no prediction.

```sh
jq '[.cases[] | select(.name == "scored-claude-haiku-4.5" or .name == "partial-two" or
    .name == "truncated" or .name == "partial-issue-40" or .name == "not-model-sorted")
  | {name, outputs, expected: (.expected
    | {decision, prediction, prediction_name, family_prediction_name, probability,
       used_outputs, sequence, results, diagnostics}
    | if .decision == "scored" then del(.decision)
      elif .decision == "not_model" then del(.prediction_name) else . end
    | del(.diagnostics[].raw_out_of_range_count))}]' \
  sdk/conformance/analyze.json > analyze.json
```
