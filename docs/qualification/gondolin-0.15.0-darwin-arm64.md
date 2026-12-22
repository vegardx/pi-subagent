# Gondolin qualification — 0.15.0, macOS arm64

Date: 2026-12-22. The 0.14.0 qualification is kept in
`gondolin-0.14.0-darwin-arm64.md`.

## Environment

| Component | Version |
| --- | --- |
| macOS architecture | arm64 |
| Node.js | 24.22.3 |
| Pi | 1.4.0 |
| Gondolin | 0.15.0 |
| Guest image | `alpine-base:0.5.0`, build `54dcf475-f250-58af-9aec-79b62dab0ad1` |
| QEMU | 11.1.0 |
| Model drive | `github-copilot/gpt-6-luna` |

## Result

`npm run qualify:gondolin`: 11 passed, 0 failed, 0 blocked. With `--no-model`
the three checks that call a paid model are reported as blocked instead.

QEMU boots took 285, 281, 278, 272, 324, 339 ms. In an earlier run a warm
checkpoint resumed in 301 ms.

## The native engine

0.15.0 replaces the in-process engine with a daemon that serves the guest's
files itself. Providers it does not recognise, ours among them, stay in this
process and are called for every operation. Probed on the production sandbox:

- all 15 ways tried to change a path named `.git` were refused, including
  symlinks, hard links, renames, and other letter case;
- a write past the workspace budget stopped at the same byte as on 0.14.0;
- the host's loopback and gateway addresses were unreachable, and public HTTPS
  worked;
- after `SIGKILL` of the host process the VM was gone within a second. On
  0.14.0 it was still running after four.
