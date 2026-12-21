# pi-muse-tether 0.2.13

Muse Code 1.5.x cuts large tool results down to about 31.8 KB. Before this update, that could stop a turn with “text projection mismatch.” Pi now accepts the shortened result and continues. Muse shows the model that it got only part of the result; Pi tells you which tool was cut and how many bytes Muse showed and omitted. Pi keeps the full result in the session journal. The model can ask for a smaller page or a filtered result if it needs more.

This truncation handling is qualified for Muse Code `1.5.0-R11039.1` and `1.5.1-R11278.1`. That does not qualify native parallel tool batching or change the strict tested-version policy. Historical failures immediately after a steer message are still being investigated.

This hotfix also fixes the installed-package smoke test when it starts from an empty npm cache. It still uses `pi-tether-core` 0.1.4 and `@muse-code/sdk` 1.4.14.
