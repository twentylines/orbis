# Orbis host service

The host service connects Orbis to its Linux host for system readings, reviewed Orbis updates, package updates and server restarts. It runs separately from the Orbis container and accepts fixed requests over a private Unix socket.

Orbis and the host service are separate components. A coordinated Orbis release can update Core, the host service and Sentinel in one reviewed operation. Updates → System reports installed versions and capabilities.

## Sentinel in the browser

Open **Settings → About → Open Sentinel** to reach the recovery page on the dashboard address. Use the arrow keys to move between controls, Enter to review and Escape to go back. Confirming a system action requires an operator session, password and any enabled two-factor code.

- **Suspend Orbis** stops the dashboard and frees memory by stopping its dedicated database and queue on standard installations. Shared services stay online. Apps, the proxy, Host and Sentinel keep running. There is no wake timer. Anyone with access to the dashboard address can use the power button to wake Orbis. Sign-in is still required.
- **Shut down Orbis** stops Orbis and all apps it manages, including the proxy, Host and Sentinel. The server stays on. Run `orbis` in the server terminal to start them again.
- **Reset Orbis** clears preferences and saved links and returns to setup. Choose whether to retain sign-in accounts.
- **Uninstall dashboard** removes the dashboard container. Reinstall the dashboard to manage the server again. Installed apps, mounted data, database, proxy, Host and Sentinel remain.
- **Restart host** and **Shut down host** affect the whole Linux machine, including services outside Orbis.

These controls require the running dashboard and matching Host service. The separate offline recovery key can only recover an interrupted update. An independently activated portal remains available through **Offline portal**.

## Local command

From Beta 2, installing or updating Orbis Host places `orbis` in `/usr/local/bin`. The host installer preserves any unrelated command or symbolic link at that path. A dashboard-only image update cannot install a host command. If your shell omits that directory, use `/usr/local/bin/orbis`. Run it on the server with an administrator account. The command uses sudo when necessary.

| Command | Effect |
| --- | --- |
| `orbis` | Start or resume the stack, check readiness and print the dashboard address |
| `orbis suspend` | Pause Orbis services while keeping applications and their proxy online |
| `orbis shutdown` | Stop the dashboard, managed apps, database, queue, proxy, Host and Sentinel |
| `orbis restart` | Restart the dashboard |
| `orbis status`, `orbis doctor` | Show health or check the running image against the enrolled installation |
| `orbis url`, `orbis version` | Print the local address or release |
| `orbis update --check` | Check the current channel for a new Orbis release without installing it |
| `orbis update` | Review the Orbis update and confirm installation. Without an interactive terminal this only checks for updates |
| `orbis logs host -f` | Follow the Host journal. See `orbis help` for other log sources |
| `orbis apps` | List installed app IDs and states |
| `orbis app restart ID` | Restart an app. Also accepts `start` and `stop` |
| `orbis backup ID`, `orbis update ID` | Back up or update one app using its `app-id:store-id` |
| `orbis update all` | Queue eligible app updates with backups. Check Tasks for individual results |
| `orbis reset-password` | Reset the operator password interactively |

After a full shutdown, `orbis` animates each startup step in an interactive terminal. On a Linux desktop, press Enter after startup to open the dashboard. Over SSH, follow the printed link. For the same Enter shortcut on a Mac, run [`scripts/orbis-ssh`](scripts/orbis-ssh) **on the Mac** with your SSH destination, for example `./scripts/orbis-ssh user@server`. It uses your SSH configuration and opens the dashboard in your default Mac browser. The Mac needs network access to the displayed address.

Finish any active tasks before stopping Orbis. Shutdown keeps Linux, Docker, unrelated containers and boot settings intact. The next start resumes managed apps that were running at shutdown. If startup fails, check `orbis status` and the service logs, then retry with `orbis`.

## Requirements

- Linux with systemd, Python 3.10 or newer, Docker with Compose, `rsync` and `git`.
- An enrolled Orbis installation running its published, digest-pinned image.
- A private `/run/orbis` directory mounted read-only into the Orbis core, with `ORBIS_HOST_SOCKET` set to `/run/orbis/host.sock` in that core's configuration.
- An operator account for update, package and restart actions.

See [host operating system updates](UPDATES.md#host-operating-system) for APT and PackageKit support. Orbis Core updates and hardware readings remain independent of package management. SMART and NVMe readings require `smartmontools` on the host.

Use the [guided installation process](INSTALLATION.md) for a new installation or Runtipi adoption. The manual commands below assume enrollment and the socket mount already exist. Changing Compose files after enrollment invalidates their saved fingerprint; do not edit them to bypass a failed check.

## Install the host service

Use a reviewed checkout of the release you intend to install. Run these commands on the Linux Docker host, from that checkout. Replace `ROOT` with the canonical absolute installation directory and `CONTEXT` with its Docker context name. Use the same values in both commands.

```sh
python3 scripts/orbis-host-service-setup.py plan ROOT --docker-context CONTEXT
sudo python3 scripts/orbis-host-service-setup.py install ROOT --docker-context CONTEXT --confirm-root ROOT
```

The plan checks enrollment, the running image, Compose configuration and the live host/container socket mount. Installation creates root-owned helper files and the `orbis-host.service` systemd unit, then verifies access from both the host and the Orbis core. It refuses to replace an existing helper installation.

The socket mount belongs only in the Orbis core. Never expose it through a public port or mount it into application containers. Keep service state, snapshots and configuration private.

## Upgrade an installed helper

Updating the Orbis container does not replace the host files under `/opt/orbis/host-service`. Use the helper upgrade command from a reviewed checkout of the required release:

```sh
python3 scripts/orbis-host-service-upgrade.py plan ROOT --docker-context CONTEXT
sudo python3 scripts/orbis-host-service-upgrade.py upgrade ROOT --docker-context CONTEXT --confirm-root ROOT
```

Review the plan before applying it. It verifies the existing installation, root ownership, systemd unit, enrollment and live socket mount. It also checks for unresolved core, package or restart operations. The plan reports the installed and candidate file hashes.

The upgrade replaces helper scripts and the systemd unit, restarts only the host service and verifies the host/core connection. It leaves the Orbis container, application containers, installation data and existing helper configuration in place. Identical source hashes require no restart. The transaction keeps the previous helper until replacement verification succeeds and restores it if activation fails.

If an upgrade is interrupted, keep its checkout and recovery files. Recover with the same installation root and Docker context:

```sh
sudo python3 scripts/orbis-host-service-upgrade.py recover ROOT --docker-context CONTEXT --confirm-root ROOT
```

Do not remove a maintenance record or transaction lock to force another update. Inspect a failed recovery locally before continuing.

## Sentinel recovery

Check **Settings → About → Sentinel recovery**, below **Reset Orbis**. The installed Sentinel collector reports system status and update progress. The operator can review and confirm an interrupted update directly in the browser. The independent account-based portal requires trusted HTTPS, an enrolled recovery operator and a confirmed emergency key.

**Open Sentinel** opens the enrolled portal when reachable from this browser. Otherwise it opens the standalone recovery page at `/recovery/` with your Orbis operator session. To use **Pause Orbis**, sign in to Orbis as an operator over trusted HTTPS and confirm the handoff. The server and application containers continue running while the Orbis controller is paused.

If Orbis loses the confirmation response, use **Check status** to read that handoff or open the independent portal when Orbis is unavailable. Check the existing handoff before starting another.

## System updates and restarts

In **Updates → System**, **Check for updates** refreshes the host's package indexes. Orbis then reads available upgrade candidates from those indexes. Viewing the page alone does not refresh indexes or install packages.

Select packages and review their proposed versions and dependencies before applying them. The host service accepts trusted installed upgrade candidates, pins their versions and repeats its dependency simulation before starting installation. Its systemd worker continues if the browser closes or the Orbis container restarts.

Package reviews expire after 15 minutes. Their creation and expiry timestamps use Unix seconds. Orbis requires a fresh review after expiry or a failed attempt, and dismisses pending reviews when you change the selection or update category.

Package installation may restart services. It does not remove packages, automatically reboot the host or provide automatic package rollback. A failed or interrupted installation blocks conflicting host operations until the package state is inspected and repaired. The System page shows its terminal output. A failed package-list refresh can be retried once its worker has stopped.

**Restart server** first opens a confirmation. The service checks for conflicting operations before requesting a restart. Applications become unavailable during the restart; the page reloads automatically when Orbis returns.

## Drive health

Monitor → Drive health reads supported SMART and NVMe data through `smartctl`. Install `smartmontools` through your host's normal package-management process if it is missing, then refresh the section.

The service collects readings on demand and caches them for one minute. It uses standby-aware reads where the device supports power detection. Sleeping, unsupported or inaccessible disks retain an explicit unavailable state. Some RAID controllers, USB bridges and manufacturer-specific attributes need additional support; a missing reading is never a healthy result.

Orbis shows available health warnings, temperatures, lifetime counters, device-reported test results and a bounded local history. Short and extended self-tests require an operator's explicit confirmation. A test can wake a disk and affect I/O performance. Keep an independent backup; a passing SMART result cannot guarantee that a drive will not fail.

## Troubleshooting

| Symptom | Next step |
| --- | --- |
| Host service update needed | Upgrade the helper from the matching reviewed release. Updating only the web container does not add host capabilities. |
| Host service disconnected | Check `systemctl status orbis-host.service` on the host and verify its private socket mount. |
| Stale socket mount | Review the enrolled Compose model before recreating only the Orbis core. Do not replace `/run/orbis` underneath a running bind mount. |
| Missing installed-release manifest | Upgrade the helper so it can verify the installed digest and local image labels. Preserve the original release identity. |
| Package download or refresh failure | Read the System page's job output. Check repository connectivity and package-manager state locally before retrying. |
| Drive health unavailable | Check helper support, `smartmontools` availability and device/controller support. |

Keep raw logs and configuration private. Remove credentials, tokens, cookies and personal paths before sharing diagnostic information.
