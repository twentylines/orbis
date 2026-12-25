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

Run this on a 64-bit Linux server with systemd.

```sh
curl -fsSL https://raw.githubusercontent.com/twentylines/orbis/main/install.sh | sh
```

It installs Docker if the server has none, asks which releases you want, and prints the address to open. There is no stable release yet, so choose **Preview** for now. Run the same command again at any time to repair or update Orbis. Your accounts, settings and apps stay.

Orbis is in beta. Moving from Runtipi or an older Orbis? The same command does it. [What it keeps and changes](INSTALLATION.md).

## Guides

| Area | Documentation |
| --- | --- |
| **Get started** | [Installation](INSTALLATION.md) · [Desktop and navigation](docs/DESKTOP-WINDOWS.md) · [App stores](docs/APP-STORES.md) |
| **Manage your server** | [Monitoring](MONITORING.md) · [Tasks](docs/TASKS.md) · [Command line](HOST-SERVICE.md#commands) · [Clusters](docs/CLUSTERS.md) |
| **Maintain and recover** | [Updates](UPDATES.md) · [App backups](BACKUPS.md) · [Account recovery](docs/ACCOUNT-RECOVERY.md) · [Sentinel](HOST-SERVICE.md#sentinel) |

---

Maintained by [Sai (@twentylines)](https://github.com/twentylines). Originally based on Runtipi. [GNU GPL v3](LICENSE).
