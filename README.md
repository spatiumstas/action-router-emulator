# action-router-emulator

GitHub Action to boot an emulated hardware router via [stavultras/router-emulator](https://github.com/stavultras/router-emulator) and run CI tests against real, unmodified router firmware (OpenWrt releases, snapshots, or custom flash dumps).

- **Zero QEMU compilation** — downloads and caches prebuilt `linux-x86_64` / `linux-aarch64` releases (`qemu-system-aarch64` for MediaTek MT7981/7986/7987/7988 and `qemu-system-mipsel` for MT7621).
- **Rootless networking** — runs headless with user-mode networking (`-w offline|user -l user`) and `127.0.0.1` port forwards.
- **Automatic lifecycle (`main` + `post`)** — starts the router in the background, waits for readiness, injects an ephemeral SSH key for passwordless CI access, and cleanly shuts down QEMU + prints console logs at the end of the job even if tests fail.
- **Caching** — caches both the emulator binaries/presets and prepared OpenWrt flash images via `actions/cache`.

## Quick Start

```yaml
jobs:
  test-openwrt:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - name: Start emulated OpenWrt router
        id: router
        uses: spatiumstas/action-router-emulator@v1
        with:
          preset: cudy-wr3000p-v1
          openwrt-version: '25.12.5'

      - name: Run tests over SSH and HTTP
        run: |
          ssh -i "${{ steps.router.outputs.ssh-key }}" \
              -o StrictHostKeyChecking=no \
              -o UserKnownHostsFile=/dev/null \
              -p "${{ steps.router.outputs.ssh-port }}" \
              root@127.0.0.1 "ubus call system board"

          code=$(curl -sS -o /dev/null -w "%{http_code}" \
            "http://127.0.0.1:${{ steps.router.outputs.http-port }}/cgi-bin/luci/")
          echo "LuCI HTTP status: $code"
          test "$code" = "200" -o "$code" = "403"
```

## Testing Across OpenWrt Versions & Architectures

```yaml
jobs:
  matrix-test:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        include:
          - preset: cudy-wr3000p-v1         # MediaTek MT7981 (ARM64)
            openwrt: '25.12.5'
          - preset: zbtlink-zbt-wg3526-16m  # MediaTek MT7621 (MIPS)
            openwrt: '24.10.0'
    steps:
      - name: Boot OpenWrt ${{ matrix.openwrt }} (${{ matrix.preset }})
        id: router
        uses: spatiumstas/action-router-emulator@v1
        with:
          preset: ${{ matrix.preset }}
          openwrt-version: ${{ matrix.openwrt }}
          wan-mode: user   # enable if tests need opkg/apk internet access

      - name: Verify system info
        run: |
          ssh -i "${{ steps.router.outputs.ssh-key }}" \
              -o StrictHostKeyChecking=no \
              -o UserKnownHostsFile=/dev/null \
              -p "${{ steps.router.outputs.ssh-port }}" \
              root@127.0.0.1 "cat /etc/openwrt_release"
```

## Using a Custom Flash Dump (`dump-dir`)

For custom OpenWrt builds or vendor firmware dumps (which require your own flash dumps rather than official OpenWrt downloads), provide `dump-dir`:

```yaml
      - name: Start router from local flash dump
        id: router
        uses: spatiumstas/action-router-emulator@v1
        with:
          preset: cudy-wr3000p-v1
          dump-dir: ./my-flash-dump
          wait-for: http:/cgi-bin/luci/
          setup-ssh: false
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `preset` | `cudy-wr3000p-v1` | Board preset name from `presets/*.ini` or path to a custom `.ini` file |
| `emulator-version` | `latest` | Release version (`latest`, `4.2`, `4.2.1`, …) |
| `openwrt-version` | `25.12.5` | Official OpenWrt version (`24.10.0`, `25.12.5`, `snapshot`). Ignored if `dump-dir` is set |
| `dump-dir` | `''` | Path to an existing flash dump directory (`*mtdN*` or `*.emmc.img`). Copied before boot |
| `wan-mode` | `offline` | WAN networking: `offline` (DHCP, isolated), `user` (NAT with internet), or `none` |
| `lan-mode` | `user` | LAN networking: `user` (`127.0.0.1` forwards) or `none` |
| `lan-ip` | `''` | Override router LAN IP (defaults to preset's `lan-ip` or `192.168.1.1`) |
| `lan-forwards` | `8080:80,8443:443,8022:22` | Comma- or semicolon-separated `hostPort:guestPort[/tcp\|/udp]` forwards (default `tcp`; `/udp` automatically adds `restrict=off` so `libslirp` forwards UDP replies) |
| `machine-options` | `''` | Extra comma-separated `-o` machine options (e.g. `ram=1024`) |
| `usb-dir` | `''` | Host directory exposed to the router as a FAT16 USB flash drive (`-u`) |
| `wan-extra` | `''` | Extra QEMU netdev options for WAN (`WAN_EXTRA`, e.g. `guestfwd`) |
| `lan-extra` | `''` | Extra QEMU netdev options for LAN (`LAN_EXTRA`) |
| `wait-for` | `openwrt` | Readiness check: `openwrt`, `console:<regex>`, `http:<path>` (`2xx`/`3xx`/`401`/`403`), `tcp:<port>`, or `none` |
| `boot-timeout` | `480` | Max seconds to wait for readiness |
| `setup-ssh` | `true` | Inject SSH key into `/etc/dropbear/authorized_keys` over serial console (`wait-for: openwrt` auto-generates a key when `ssh-public-key` is empty; `wait-for: console:` injects only when `ssh-public-key` is provided) |
| `ssh-public-key` | `''` | Public key to inject; if empty and `setup-ssh: true`, an ephemeral ed25519 keypair is generated |
| `cache` | `true` | Cache emulator packages and prepared OpenWrt flash directories via `actions/cache` |
| `token` | `${{ github.token }}` | GitHub token for Releases API requests |

## Outputs

| Output | Description |
| --- | --- |
| `http-port` | Forwarded host port for guest `:80` |
| `https-port` | Forwarded host port for guest `:443` |
| `ssh-port` | Forwarded host port for guest `:22` |
| `ssh-key` | Path to generated private SSH key (when `setup-ssh: true` and `ssh-public-key` is empty) |
| `lan-ip` | Effective router LAN IP |
| `console-sock` | Serial console UNIX domain socket path |
| `monitor-sock` | QEMU monitor UNIX domain socket path |
| `console-log` | Serial console log file path |
| `emulator-dir` | Path to unpacked `Router-Emulator` directory |
| `pid` | Background launcher PID |

## Requirements & Notes

- **Supported runners:** Linux `x86_64` (`ubuntu-latest`) and Linux `aarch64` (`ubuntu-24.04-arm`).
- **Host dependencies:** Automatically installs `mtd-utils` (`ubinize`) or `gdisk` (`sgdisk`) via `apt-get` only when building an OpenWrt flash image from scratch and they are missing.
- **OpenWrt versions:** Not every board exists in older OpenWrt releases (e.g. `zbtlink-zbt-wg3526-16m` and `xiaomi-redmi-ax6000` support 23.05/24.10/25.12, while `cudy-wr3000p-v1` requires 25.12+). OpenWrt `snapshot` builds do not include LuCI by default, so SSH works while HTTP does not.
- **Development:**
  ```bash
  npm install
  npm run typecheck
  npm test
  npm run build
  ```
