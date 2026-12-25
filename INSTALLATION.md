# Installation

```sh
curl -fsSL https://raw.githubusercontent.com/twentylines/orbis/main/install.sh | sh
```

This one command installs Orbis, repairs it, updates it, and moves an existing Runtipi or older Orbis to the current release. It finds the existing installation by itself and keeps its accounts, settings, apps and app data. Apps keep running the whole time.

## What you need

- 64-bit Linux on an x86 or ARM processor, with systemd. On a Raspberry Pi, use a 64-bit system.
- Root access, directly or with `sudo`.
- About 2 GB of free disk space.

If the server has no Docker, the installer adds it from the distribution's own packages: Debian, Ubuntu, Raspberry Pi OS, Fedora, Arch, openSUSE and their relatives. RHEL, Rocky, AlmaLinux and CentOS get it from Docker's repository. On anything else, install Docker first.

## Options

Add these after `sh -s --`, for example `curl … | sh -s -- --channel preview`.

| Option | Effect |
| --- | --- |
| `--channel stable`, `--channel preview` | Choose the update channel without being asked. While there is no stable release to install yet, only `preview` offers one |
| `--data FOLDER` | Where the data of a new installation goes. The default is `/opt/orbis/server`. The folder has to be empty and outside the ones Orbis keeps itself in |
| `--address ADDRESS` | The address other devices use, if Orbis finds the wrong one |
| `--http-port PORT`, `--https-port PORT` | Use other ports than 80 and 443 |

A server without internet can be installed from two files of a [release](https://github.com/twentylines/orbis/releases): run `orbis-x86_64 install orbis.orbis` or `orbis-aarch64 install orbis.orbis`. The dashboard, database and proxy images must already be on that server.

## What happens

1. The new release is downloaded and its signature checked. Nothing has changed yet.
2. Orbis stops. Apps do not.
3. The database and settings are saved.
4. The new release starts. The dashboard and [Sentinel](HOST-SERVICE.md#sentinel) have to answer correctly.
5. If it does not, the previous version and its data come back by themselves, and the installer says why.

A power cut or restart in the middle is handled the same way when the server is back.

Only five things stop an installation before it begins: a package that is not signed by Orbis, too little disk space, data that cannot be read, a container of your own that is called `runtipi`, `runtipi-db` or `runtipi-reverse-proxy`, or a release too new for the installer you have. Running the command above again solves the last one.

One update, restore or backup runs at a time. A second update or restore is refused until the first one is over. An update ends a running backup and starts the app it was copying.

## Where things are

| Path | Contents |
| --- | --- |
| `/opt/orbis` | The Orbis program, with the current and previous release |
| `/opt/orbis/server` | Data of a new installation. An existing one stays where it is |
| `/var/lib/orbis` | What Orbis needs to resume or undo an update |
| `/usr/local/bin/orbis` | The [command](HOST-SERVICE.md#commands) |

Leftovers of earlier Orbis installers are removed once the new release runs.

## Coming from an older version

- **Orbis 0.9.15 beta 1 and earlier** cannot install this kind of release from **Updates**. Run the command above once. Later updates work from the dashboard again.
- **Runtipi** installations are taken over in place. Update to the newest Runtipi release first. Going back to Runtipi afterwards is only possible from your own backup.
- Backups made by an earlier Orbis can still be restored. New ones cannot be opened by earlier versions.
- An app picks up changes to how Orbis runs apps the next time it starts.

## Private access with Tailscale

Open **Settings → Integrations** and set up Tailscale. Orbis installs it on the server if needed, shows the sign-in link, and requests the certificate for the server's private name.

The address is `https://server.your-tailnet.ts.net`. It ends in `:8443` if something else already uses that name, if Orbis only listens on your home network, or if an earlier version set it up that way.

One setting belongs to your tailnet, not to the server: turn on [HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates). The server's name then appears in public certificate logs.

Every app gets its own HTTPS address on the same name, such as `https://server.your-tailnet.ts.net:21000`. It keeps that port for good. The app's other addresses, ports and settings stay as they are. An app that has no open port asks for your Orbis sign-in there.

## If something goes wrong

Run `orbis doctor` on the server. It checks each part and says how to fix what it finds. Then run the install command again. It repairs damaged or missing parts and keeps your data.

If the dashboard does not open, use [Sentinel](HOST-SERVICE.md#sentinel) at `/recovery/` on the same address.
