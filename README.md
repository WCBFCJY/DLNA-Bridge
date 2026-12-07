# DLNA-Bridge

[English](README.md) | [中文](README_ZH.md)

**DLNA-Bridge** is a single-file, zero-dependency DLNA / UPnP dual-NIC isolating bridge tool built exclusively with Node.js / Bun built-in modules. It safely bridges a control point (user network) and an upstream DLNA server (media server or renderer) located on separate networks/interfaces—such as across VLANs, guest/IoT networks, or multi-homed NAS hosts—without L2 bridging or cross-network IP leakage. The repository also includes an automated container entrypoint script ([`init.py`](init.py)), [`docker-compose.yml`](docker-compose.yml) for Python-based Docker images, and a lightweight SSDP discovery utility ([`tools/dlna-discover.js`](tools/dlna-discover.js)).

## Key Features

- **Strict Dual-NIC Isolation**:
  - **Upstream DLNA Server Perspective**: SSDP `M-SEARCH` discovery, device description fetching, SOAP control requests, media streaming, and GENA event subscriptions/callbacks strictly bind to `--client-nic` (`localAddress`). Neither `--server-nic` nor the control point's IP address ever appears in traffic or payloads sent to the upstream DLNA server.
  - **Control Point (User) Perspective**: SSDP responses/announcements, `LOCATION`, `URLBase`, `controlURL`, `eventSubURL`, `SCPDURL`, `<icon><url>`, `DIDL-Lite` `<res>` / `<upnp:albumArtURI>` URLs, GENA `SID`s, and `NOTIFY` events all point to `--server-nic`, preventing exposure of the upstream DLNA server IP or `--client-nic`.
- **Application-Layer Rewriting & Security Hardening**:
  - Rewrites upstream HTTP URLs on the target host to `http://<server-nic>:<server-port>/u/<base64url(upstreamUrl)>` and restores them transparently (across paths, query strings, and nested XML payloads) when forwarding upstream.
  - Supports multi-depth XML entity-escaped URL rewriting (plain XML, SOAP-embedded `DIDL-Lite`, and GENA `LastChange`) while preserving standard XML namespace and `encodingStyle` domain URIs.
  - Supports `GET` / `HEAD` and `Range` / `206 Partial Content` media streaming directly without redirects; when upstream omits `Content-Type`, sniffs only initial bytes to distinguish XML payloads from binary media streams without full-file buffering.
  - Enforces strict verbatim hostname matching against `--target` and `--rewrite-hosts` (rejecting non-`http:` schemes, third-party hosts, and trailing-dot bypass variants like `127.0.0.1.`), replacing disallowed service/resource URLs with `/blocked` (or `http://<server-nic>:<server-port>/blocked`).
  - Performs IP boundary translation in text/XML payloads and HTTP headers (toward user: `targetHost` / `configuredTargetHost` / `targetIp` / `clientNic` -> `serverNic`; toward upstream: `userIp` / `serverNic` -> `clientNic`), leaving unrelated third-party IPs untouched and stripping hop-by-hop headers (including dynamic `Connection` tokens).
- **Access Control & Device Customization**:
  - `--allow-ips` restricts both HTTP and SSDP access to a comma-separated IPv4 allowlist (non-listed clients receive HTTP `403` and no SSDP reply).
  - `--device-name` completely overrides `<friendlyName>`, `--name` prepends a prefix, and `--uuid` overrides the device UUID (both SSDP and device description `<UDN>`).
- **Ready-Gating & Auto-Recovery**:
  - User-facing HTTP and SSDP listeners stay closed until upstream discovery and device description retrieval succeed (HTTP returns `503 not ready` during transitions).
  - Failed discovery/activation attempts retry with exponential backoff (`5s`, `10s`, `20s`, ... capped at `3600s`), resetting to `5s` once ready.
  - Sends periodic `ssdp:alive` announcements every `120s` (`max-age=1800`). Periodic health checks (default `600s`) and debounced checks (`60s`) on upstream network failures detect disconnection, immediately emit `ssdp:byebye`, close user-side sockets, and re-enter the discovery loop.
  - Graceful shutdown (`SIGINT` / `SIGTERM`) emits `ssdp:byebye` and quietly unsubscribes active upstream GENA subscriptions.

## Architecture

```text
Control Point ⇄ [Server NIC: --server-nic] dlna-bridge.js [Client NIC: --client-nic] ⇄ Upstream DLNA Server
                        │                                          │
            - SSDP UDP (default 1900)                  - Unicast/Multicast SSDP M-SEARCH
            - HTTP /device.xml (/rootDesc.xml, /)      - Upstream HTTP probing & requests
            - /u/<base64url> SOAP/Media/Sub            - GENA callback listener /cb/<sid>
                                                       - User media relay /p/<token> (relay mode, 8300)
```

## Project Structure

| File | Description |
| --- | --- |
| [`dlna-bridge.js`](dlna-bridge.js) | Main DLNA-Bridge program (single-file, zero dependencies, Node.js & Bun compatible) |
| [`docker-compose.yml`](docker-compose.yml) | Docker Compose configuration for Python-based container deployment via `init.py` |
| [`init.py`](init.py) | Container entrypoint script for Python-based Docker images (resolves/installs Bun and launches DLNA-Bridge) |
| [`tools/dlna-discover.js`](tools/dlna-discover.js) | CLI SSDP `M-SEARCH` discovery tool for inspecting or discovering upstream DLNA server info on a LAN/NIC |
| [`dlna-bridge.test.js`](dlna-bridge.test.js) | E2E, dual-NIC isolation, recovery, and security regression test suite (`node:test`) |

## Quick Start

### Clone & Start with Docker Compose (via `init.py`)

```bash
git clone <repo-url> dlna-bridge
cd dlna-bridge
# Edit TARGET / SERVER_NIC / CLIENT_NIC in docker-compose.yml
docker compose up -d && docker compose logs -f
```

> See [Docker Usage (with `init.py`)](#docker-usage-with-initpy) for environment variables and offline Bun setup.

### Direct Execution (Node.js / Bun)

Requirements: Node.js (18+ recommended for `node:test`) or Bun.

```bash
git clone <repo-url> dlna-bridge
cd dlna-bridge

node dlna-bridge.js \
  --target 192.168.10.50:1400 \
  --server-nic 192.168.1.10 \
  --client-nic 192.168.10.10
```

Or run with Bun:

```bash
bun dlna-bridge.js \
  --target 192.168.10.50:1400 \
  --server-nic 192.168.1.10 \
  --client-nic 192.168.10.10
```

### CLI Options

**Required:**

| Option | Description |
| --- | --- |
| `--target <host[:port]>` | Upstream DLNA server IPv4 or hostname with optional port and optional `http://` prefix (e.g., `192.168.10.50:1400`) |
| `--server-nic <IPv4>` | Local server-side IPv4 address facing control points (cannot be `0.0.0.0`) |
| `--client-nic <IPv4>` | Local client-side IPv4 address facing the upstream DLNA server (cannot be `0.0.0.0`) |

**Optional:**

| Option | Default | Description |
| --- | --- | --- |
| `--target-port <0-65535>` | `0` | Fallback HTTP port for probing `/rootDesc.xml`, `/description.xml`, `/` if SSDP yields nothing and `--target` omits a port |
| `--server-port <0-65535>` | `8200` | Server-side HTTP listening port (`0` for ephemeral port) |
| `--client-port <0-65535>` | `0` | Client-side HTTP port for GENA event callbacks (`0` for ephemeral port; cannot be `8300` when `--ip-port-mode relay` is set) |
| `--ssdp-port <1-65535>` | `1900` | Server-side SSDP UDP listening port |
| `--target-ssdp-port <1-65535>` | `1900` | Upstream SSDP port used during discovery |
| `--allow-ips <ip1,ip2,...>` | Unrestricted | Comma-separated IPv4 allowlist for both HTTP and SSDP access |
| `--device-url <URL>` | Auto-discover | Explicit upstream `http://` device description XML URL (skips SSDP discovery; IPv6 literals are not supported) |
| `--device-name <name>` | Upstream value | Overrides `<friendlyName>` completely (takes precedence over `--name`; cannot be blank) |
| `--name <prefix>` | None | Prepends a prefix to the upstream `<friendlyName>` |
| `--uuid <UUID>` | Upstream value | Overrides the device UUID in SSDP responses/notifications and description `<UDN>` |
| `--rewrite-hosts <hosts>` | None | Comma-separated extra hostnames allowed for proxy URL rewriting |
| `--health-interval <1-86400>` | `600` | Upstream health check interval in seconds (`1`–`86400`) |
| `--ip-port-mode <direct or relay>` | Normal rewrite | User media address policy: `direct` keeps `IPv4:port` untouched; `relay` rewrites it to the client NIC on port `8300` and fetches it back through the proxy |
| `--debug` | Off | Enable verbose debug logs |
| `--help` / `-h` | - | Show CLI help and exit |

> **Strict Validation**: Numeric options, ports, `--allow-ips`, `--rewrite-hosts`, `--device-name`, `--uuid`, and `--ip-port-mode` are strictly validated on startup; invalid values cause immediate failure rather than silently falling back to defaults.

### User Media Address Handling (`--ip-port-mode`)

When a control point puts a user-side media URL into `SetAVTransportURI`, the proxy normally replaces the user IPv4 in `IPv4:port` with the client NIC address. If the upstream DLNA server needs to access user-side media sources, this option changes that behavior:

| Value | Behavior |
| --- | --- |
| omitted | Default: both `IPv4:port` and bare IPv4 are replaced with the client NIC address |
| `direct` | Direct allow: keep `IPv4:port` untouched and replace bare IPv4 only; routing and firewall rules for "upstream DLNA server → user media port" are your responsibility |
| `relay` | Reverse proxy: rewrite `http://user-ip:port/path` to `http://<client-nic>:8300/p/<token>/path` and fetch the user media back through DLNA-Bridge |

`relay` mode:

- The relay always listens on the client NIC at port `8300` (so `--client-port` cannot be `8300`); if port `8300` is in use or binding fails, the process exits with code `1`.
- Requests are accepted only from the resolved upstream DLNA server IPv4 (`--target`, or the description host when it differs) and only `GET`/`HEAD` without a request body; invalid or tampered tokens return `403`, expired tokens `410`, and a not-ready state `503`.
- The `/p/<token>` prefix is stripped and the original path/query is forwarded; `Range`/`206` are passed through, hop-by-hop headers (including `Connection` header tokens) and `Host` are dropped, response headers are IP-sanitized, and the upstream connection is bound to `--server-nic` so the user only sees the server NIC address.
- Both relative and absolute `http://` `Location` / `Content-Location` redirects pointing back to the same user media `IPv4:port` are rewritten back to the relay URL (with query-string IP sanitization); `https://` redirects and redirects to other hosts or ports are left untouched.
- As with GENA callbacks, the upstream DLNA server must be able to reach `--client-nic:8300`.

> Both `direct` and `relay` only affect IPv4 addresses with an explicit port; bare IPv4 addresses are always replaced by the default rule.

### Endpoints, Network Ports & Built-in Limits

| Scope | Details |
| --- | --- |
| **User-facing Endpoints (`--server-nic:<server-port>`)** | `GET`/`HEAD` `/device.xml`, `/rootDesc.xml`, `/` (rewritten description XML); `/u/<base64url>` (SOAP control, media streaming, GENA `SUBSCRIBE`/`UNSUBSCRIBE`) |
| **Upstream-facing Endpoints (`--client-nic`)** | `NOTIFY` `/cb/<sid>` on `--client-port` (GENA callbacks); `GET`/`HEAD` `/p/<token>/...` on port `8300` (when `--ip-port-mode relay` is enabled) |
| **Firewall: Control Point ↔ `--server-nic`** | UDP `1900` (or `--ssdp-port`, plus multicast `239.255.255.250`); TCP `--server-port` (`8200`); outbound TCP to control point GENA callback port; outbound TCP to user media port (in `relay` mode) |
| **Firewall: `--client-nic` ↔ Upstream DLNA Server** | Outbound UDP to `--target-ssdp-port` (`1900`); outbound TCP to upstream DLNA server device/media ports; inbound TCP to `--client-port` (GENA `NOTIFY`); inbound TCP to `8300` (in `relay` mode) |
| **Protocol & Resource Limits** | Request body max `4 MiB` (`413`); XML/text response & GENA callback max `8 MiB`; max `256` concurrent GENA subscriptions (`Second-86400` cap; `CALLBACK` must match subscriber IPv4); binding privileged ports (e.g. `< 1024`) requires root / `CAP_NET_BIND_SERVICE` |

## Docker Usage (with `init.py`)

`init.py` is designed as the startup script for a Python-based Docker image that **automatically reads and executes `/app/init.py` by default**. A ready-to-edit [`docker-compose.yml`](docker-compose.yml) is also included in the repository root.

### How `init.py` Works

1. Locates `dlna-bridge.js` under `PROJECT_DIR` (defaults to the directory containing `init.py`, i.e., `/app`).
2. Reads required environment variables `TARGET`, `SERVER_NIC`, and `CLIENT_NIC`, plus optional forwarding variables `IP_PORT_MODE`, `ALLOW_IPS`, `DEVICE_NAME`, `DEBUG`, and `EXTRA_ARGS` (lowercase aliases such as `target`, `server-nic`, `client-nic`, `ip-port-mode`, `allow-ips`, `device-name`, `debug`, `extra-args` are also accepted).
3. Resolves the Bun runtime:
   - Uses `BUN_BIN` or an existing `bun` binary on `PATH` if available.
   - Otherwise, when running on Linux and `BUN_INSTALL` allows (default `if-missing`), installs Bun automatically (`x86_64/amd64` -> `x64`, `aarch64/arm64` -> `arm64`, with automatic Alpine `musl` detection via `/etc/alpine-release`):
     - Checks `PROJECT_DIR` first for a local archive matching `bun-linux-<arch>[-musl]*.zip` for offline setup (validates archive paths and extracts directly without needing `SHASUMS256.txt`);
     - Otherwise downloads `<BUN_BASE_URL>/bun-v<BUN_VERSION>/<asset>.zip` and `SHASUMS256.txt`, verifies the SHA-256 checksum, and extracts to `BUN_DIR` (default `/tmp/bun`).
4. Prints the detected Bun version, switches working directory to `PROJECT_DIR`, and replaces the process via `os.execvpe` (or `subprocess.run` on Windows) running:
   ```text
   bun <PROJECT_DIR>/dlna-bridge.js --target <TARGET> --server-nic <SERVER_NIC> --client-nic <CLIENT_NIC> [optional flags...]
   ```

### Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `TARGET` (or `target`) | Yes | - | Passed as `--target` |
| `SERVER_NIC` (or `server-nic`) | Yes | - | Passed as `--server-nic` |
| `CLIENT_NIC` (or `client-nic`) | Yes | - | Passed as `--client-nic` |
| `IP_PORT_MODE` (or `ip-port-mode`) | No | - | Passed as `--ip-port-mode <value>` (`direct` or `relay`) |
| `ALLOW_IPS` (or `allow-ips`) | No | - | Passed as `--allow-ips <value>` |
| `DEVICE_NAME` (or `device-name`) | No | - | Passed as `--device-name <value>` |
| `DEBUG` (or `debug`) | No | `false` | Appends `--debug` when set to `true`/`1`/`yes`/`on` (`false`/`0`/`no`/`off` disables) |
| `EXTRA_ARGS` (or `extra-args`) | No | - | Extra CLI arguments appended to `dlna-bridge.js` (parsed via `shlex.split`, e.g., `--server-port 8200 --name "[Bridge] "`) |
| `PROJECT_DIR` | No | Directory of `init.py` (`/app`) | Project directory containing `dlna-bridge.js` |
| `BUN_BIN` | No | `bun` | Custom Bun executable path or command name |
| `BUN_INSTALL` | No | `if-missing` | Install policy when Bun is missing: `if-missing`, `true`/`1`, or `false`/`0` |
| `BUN_VERSION` | No | `1.4.5` | Bun version to download/use (e.g., `1.4.5`) |
| `BUN_DIR` | No | `/tmp/bun` | Directory where Bun archives are downloaded and extracted |
| `BUN_BASE_URL` | No | `https://github.com/oven-sh/bun/releases/download` | Base download URL for Bun release assets |

> **Tip**: Dedicated environment variables cover `--ip-port-mode`, `--allow-ips`, `--device-name`, and `--debug`; any other flags supported by `dlna-bridge.js` (such as `--server-port`, `--client-port`, `--ssdp-port`, `--rewrite-hosts`, `--name`, or `--uuid`) can be passed via `EXTRA_ARGS`.

## Discovery Utility: `tools/dlna-discover.js`

Sends an SSDP `M-SEARCH` (`ST: ssdp:all`) multicast query to `239.255.255.250:1900` and prints discovered DLNA servers (`LOCATION`, source address/port, `ST`, `USN`, and `SERVER`):

```bash
# Default interface, 3000 ms timeout
node tools/dlna-discover.js

# Specific local IPv4 interface and 5000 ms timeout
node tools/dlna-discover.js --interface 192.168.10.10 --timeout 5000
```

## Running Tests

[`dlna-bridge.test.js`](dlna-bridge.test.js) provides an E2E and security regression suite using loopback addresses (`127.0.0.1`–`127.0.0.4`) to simulate dual-NIC isolation, covering:

- Required argument and strict parameter parsing validation
- Exponential backoff retry policy (`5s` to `3600s` + reset)
- Client/upstream DLNA server and server/user handshakes (unicast & multicast SSDP)
- SOAP `Browse` / `SetAVTransportURI`, `Range/206` media streaming, `/u/` URI restoration, and GENA `SUBSCRIBE`/`NOTIFY`/`UNSUBSCRIBE`
- Packet source and strict payload IP-isolation audits
- Late upstream DLNA server startup, disconnect teardown, and automatic recovery
- Trailing-dot hostname bypass protection, SSRF prevention, `--allow-ips` enforcement, and `--device-name` override

Run with:

```bash
node --test dlna-bridge.test.js
# or
node dlna-bridge.test.js
```

> **Note**: The test suite binds `127.0.0.2`, `127.0.0.3`, and `127.0.0.4` on the loopback interface. This works out of the box on Windows and most Linux systems; macOS may require configuring loopback aliases on `lo0`.

## Known Limitations

- Proxies plain `http` control/media streams only; HTTPS, DTCP, and encrypted content are not supported.
- Only IPv4 addresses are supported for NIC bindings and target hosts.
- Upstream GENA event delivery requires the upstream DLNA server to have a route back to `--client-nic`.
- If the upstream DLNA server returns `DIDL-Lite` media URLs pointing to additional hostnames, add them via `--rewrite-hosts`; otherwise they will be blocked as `/blocked`.
- `--ip-port-mode relay` always occupies port `8300` on the client NIC (conflicting with `--client-port 8300`) and requires the upstream DLNA server to reach that address; all existing playback links become invalid after a process restart.
- If the user media server redirects to an `https://` URL or a different host/port, the relay does not rewrite that redirect; playback may fail or expose the redirect target.
- Docker `network_mode: host` requires a Linux host; on Windows/macOS, Docker Desktop runs inside a VM where `host` networking generally cannot expose physical host dual-NIC IPs or LAN SSDP multicast—run directly via Node.js or Bun instead.

## License

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](https://www.gnu.org/licenses/gpl-3.0.html)

This project is licensed under the **GNU General Public License v3.0 (GPL-3.0)**. See the [GNU GPL v3 license text](https://www.gnu.org/licenses/gpl-3.0.html) for details.
