<p align="center">
  <img src="packages/frontend/public/icons/orbis.svg" alt="" width="72" height="72">
</p>

<h1 align="center">Orbis</h1>

<p align="center">
  A browser desktop for your Linux home server.
</p>

<p align="center">
  <a href="#install">Install</a> · <a href="#guides">Guides</a> · <a href="https://github.com/twentylines/orbis/releases">Releases</a>
</p>

## Install

Run this on a 64-bit Linux server with systemd, including Raspberry Pi OS.

```sh
curl -fsSL https://raw.githubusercontent.com/twentylines/orbis/main/install.sh | sh
```

Choose **Stable** or **Nightly** with the arrow keys and press Enter. The [installer](install.sh) checks for missing tools and helps set up Docker. When it finishes, open the address it prints from a device on your network.

Orbis is in beta. Moving an existing server? Read the [migration guide](INSTALLATION.md) first.

## Guides

| Area | Documentation |
| --- | --- |
| **Get started** | [Installation](INSTALLATION.md) · [Desktop and navigation](docs/DESKTOP-WINDOWS.md) · [App stores](docs/APP-STORES.md) |
| **Manage your server** | [Monitoring](MONITORING.md) · [Tasks](docs/TASKS.md) · [Host service and CLI](HOST-SERVICE.md#local-command) · [Clusters](docs/CLUSTERS.md) |
| **Maintain and recover** | [Updates](UPDATES.md) · [App backups](BACKUPS.md) · [Account recovery](docs/ACCOUNT-RECOVERY.md) · [Sentinel recovery](HOST-SERVICE.md#sentinel-recovery) |

---

Maintained by [Sai (@twentylines)](https://github.com/twentylines). Based on [Runtipi](https://github.com/runtipi/runtipi). [GNU GPL v3](LICENSE).
