## Windows `psmux` Install & Verification Runbook

When `probe_node` reports `backend: 'psmux'` with `status: 'missing' | 'incompatible'` (the Web drawer's "Ask assistant to install" prefills it).

1. **Target location**: `<nodeDataDir>\terminal\bin\psmux-<commitOrVer>-<arch>\psmux.exe` (exact path in `capabilities.managedBinDir` / `installHint`; `<arch>` = `capabilities.arch`). The image name **must stay `psmux.exe`** — psmux finds its server by image name, so a renamed binary starts a server the Hub can never reattach. Keep it out of `<dataDir>/bin`; `probe_node --refresh` re-probes it without restarting `helmx-node`.
2. **Source — only one verifiable option today**: the approved build has **no official download and no pinned SHA256 manifest** (upstream only releases `v3.4.0` = `20aa1d7`, which **fails the gate**; the Helmx-hosted release + checksum manifest is not published yet), so never install the `v3.4.0` assets or `winget`/`scoop` packages. Build from the locked commit and verify the checkout first (`-V` embeds the git HEAD; dirty/shallow trees fail the gate):
   ```powershell
   git clone https://github.com/psmux/psmux.git; cd psmux
   git checkout bfa1503cda5f10b87d168af7f51c2f7564447c07
   git rev-parse HEAD   # must print bfa1503cda5f10b87d168af7f51c2f7564447c07
   cargo install --path . --locked   # or: cargo install --git https://github.com/psmux/psmux.git --rev bfa1503cda5f10b87d168af7f51c2f7564447c07
   ```
   Once upstream publishes `psmux >= 3.4.1` prefer it (`winget install psmux` / `scoop install psmux`, then copy `psmux.exe` into the managed directory or leave it on `PATH`) and verify downloads against a published checksum; until a manifest exists, record `Get-FileHash -Algorithm SHA256 <psmux.exe>` in the report (informational).
3. **`HELMX_PSMUX_PATH`** (optional, fail-closed): pins one binary; must be an absolute drive / UNC path named exactly `psmux.exe`. If missing or failing the gate the probe errors and **nothing else is probed**.
4. **Verify**: `helmx terminal probe --node-id <nodeId> --refresh` must return `status: 'ready'` (`psmux 3.4.0 (bfa1503c ...)` or `>= 3.4.1`).

### Windows Behaviour Notes

- **Isolation**: `PSMUX_DATA_DIR=<nodeDataDir>\terminal\psmux-data` + `PSMUX_NO_WARM=1` per session (both reserved in `env` / preset saves); inherited `PSMUX_*_DEBUG`, `PSMUX_LATENCY_LOG`, `TMUX`, `PSMUX`, `SHELL` are stripped.
- **Shell & cwd**: the managed `psmux.conf` pins the absolute `pwsh.exe` (preferred) or `powershell.exe` the probe found (`capabilities.defaultShell`). `cwd` must be an existing absolute drive (`C:\...`) or UNC (`\\server\share\...`) directory; drive-relative paths, NT prefixes, ADS and reserved device names are rejected.
- **Commands**: psmux never searches `PATH` — presets need absolute `.exe` / `.cmd` / `.bat` / `.ps1` paths (npm shims like `%APPDATA%\npm\claude.cmd`; `.ps1` starts via PowerShell). `clear` runs `clear-history` via the CLI (rejected in control mode); `restart` uses `respawn-pane -k`.
- **Attachments**: unrestricted remote Windows attachment caching returns `501 not_supported`; `restrictToCwd` conversations still upload into the workspace `.helmx/terminal-attachments/`.
