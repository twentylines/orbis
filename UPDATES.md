# Updates

Open **Updates** from the dock, or choose **Open Update Center** in Settings. Application, Orbis and host operating system updates are separate operations.

## Orbis

The Orbis card shows the installed release, available release and changelog. Select the download button to prepare the update. On hosts that support advance downloads, Orbis verifies the image before asking you to install it. The confirmation expands inside the download card. If you navigate elsewhere while the download runs, it appears in a dialog. Choose **Update** to install or **Cancel** to dismiss.

**Updates** and **Settings → About** show the installed build number when the image provides one. The first candidate or release build requested each day in Singapore uses the date in YYMMDD format. Later requests add a letter, such as `261212`, `261212b` and `261212c`. Retrying the same workflow run keeps its number. A failed request can leave a gap. Version numbers still determine upgrade order.

The host service verifies the release tag, source commit and immutable image digest. Releases using the current installation protocol back up control storage and pause only Orbis control services; installed app containers and their data remain live. A failed start restores the verified control backup. Unknown storage writers or changed ownership still block the operation. Older release protocols retain their original requirement for stopped apps.

During an update, keep the dashboard tab open. The same address switches to a maintenance page while Core restarts. It uses fresh Sentinel readings for the current job and release, with the Host or update worker as a fallback. During download, the page shows transferred bytes out of the compressed image size, excluding layers Docker already has. If the registry and Docker layer list cannot be matched, it reports the bytes observed and leaves the total pending. Unpacking shows completed layers. Installation, restart and verification follow reported steps. Orbis reopens after the update result and dashboard readiness checks agree. If an update stops, choose **Open Sentinel** or follow the [server recovery instructions](INSTALLATION.md#local-recovery-for-an-interrupted-update).

Run `orbis update --check` on the server to see the available Orbis release. Run `orbis update` in a terminal to review it and confirm installation. You can follow progress in the dashboard. `orbis update all` still updates apps only.

Core updates require an authenticated operator, a healthy enrolled image and the Orbis host service. If an older installation cannot start an update from the browser, rerun the current installer on that server:

```sh
curl -fsSL https://twentylines.github.io/orbis/install | sudo python3
```

For an existing Orbis installation, this upgrades the host helper and updates Orbis automatically. It retains accounts, settings and apps. An already current release is reported as up to date; an older pinned installer cannot downgrade it. See [installation requirements](INSTALLATION.md) and [host service setup and recovery](HOST-SERVICE.md).

### Older builds and recovery

**Deprecated build** warns that automatic updates may fail. **Critical vulnerability** means the installed version has a known security issue. Check for a fixed release even if your channel has no update yet. An advisory cannot install or remove software.

**Installer required** appears for a new major version or a release whose tested upgrade path starts after your installed version. Take a verified backup first. Run the CLI installer above on the same server and select the existing installation. It refreshes the supporting services and uses the normal compatibility and health checks. Do not uninstall, erase data or choose a fresh installation to work around an error.

If the dashboard stops responding, open Sentinel at `/recovery/` or run `orbis recovery` in a server terminal. Recover an interrupted update before starting another one. When no update needs recovery, type `restart` to restart just the dashboard. Check the result with `orbis doctor`. If Host itself is unavailable, check `systemctl status orbis-host.service` and keep the installation and backups intact.

Maintainers can set an exact published tag to `"deprecated"` or `"critical"` in [build-status.json](build-status.json) on main. Remove its entry to clear the notice. Clients starting with 0.9.14 read the map on update checks, normally every ten minutes while open. The map contains no commands. The release pipeline sets the minimum OTA version separately from the tested predecessor.

### Moving on from Orbis 0.9.1

Moving from 0.9.1 to the coordinated updater requires a one-time installer upgrade. Run the [official 0.9.2 beta 38 bridge installer](https://github.com/twentylines/orbis/releases/download/v0.9.2-beta.38/install-orbis.py) and select your existing installation. The bridge keeps your accounts, settings and apps, and upgrades Host and Sentinel. Once the bridge is healthy, select Nightly and use **Updates** to move onto 4.12. The **Review stable install** action becomes available for a compatible Stable release.

The default installer keeps serving the last verified Stable option until a replacement is available. If the migration is offered on Nightly, review and acknowledge that channel when you run the bridge installer.

An interrupted update must be inspected or recovered before another update starts. A request timing out does not mean the update stopped; check the recorded job before trying again. Keep the server's private backup and recovery journals until the updated server is healthy. The upstream Runtipi installer and CLI update command do not apply the Orbis release protocol.

### Release channels

Orbis compares the major, minor and patch numbers first. Within each version, every beta comes before the Golden Candidate (GC), followed by the final release. For example, `0.9.14 beta 999` < `0.9.14 GC` < `0.9.14` < `0.9.15 beta 1`.

Settings shows the server's **Stable** or **Nightly** channel. Stable receives final releases. Nightly also receives beta and release-candidate builds, which may contain unfinished features or regressions. Selecting Nightly opens a warning and requires confirmation; it does not immediately install an update. Channel changes require an operator and a current host service.

To leave Nightly while running a prerelease, choose **Review stable install**. Orbis reviews the latest Stable release and asks for confirmation before installing it. The channel changes only after that release is healthy. Cancelling or a failed installation keeps Nightly selected. Compatibility base and data checks still apply. A server already running a final release can switch channels without reinstalling it.

The downgrade list on Stable contains final releases only. On Nightly, it also contains older beta or release-candidate builds of the currently installed version, but never prereleases of an earlier version. For example, `1.2.0 beta 3` can offer `1.2.0 beta 2` and older final releases, but not `1.1.0 beta 4`.

A Nightly installer asks for the same risk acknowledgement. Unattended installation requires `--accept-nightly` in addition to the usual installation options. Nightly updates and returning to Stable require the host service.

### Critical security updates

A release explicitly marked critical shows a red **Critical update** action and a caution message above its changelog. This applies to both channels and does not enable automatic updates, change channels or skip verification. Release maintainers mark an urgent security release with `<!-- orbis-update-priority: critical -->` at the start of its release notes, before the changelog; ordinary releases omit it. The release manifest records the same priority.

## Applications

Available app updates use each app's configured store and existing installation identity. Open an app update to review its configuration and store release notes, or choose **Update all** to update the available apps. The interface reports when a store supplies no changelog. Refreshing app stores does not update Orbis.

In a cluster, Orbis releases are listed separately by server. **Update all Orbis** updates member servers before the admin server and stops on a failed member acknowledgement. **Update all apps** is a separate action.

## Host operating system

Orbis and application updates work independently of the distribution’s package manager. On hosts that manage packages externally, use the distribution’s own tools for OS updates.

- **APT** supports Ubuntu 22.04, 24.04 and 26.04 and Debian 12 and 13, including 64-bit Raspberry Pi OS reporting those Debian releases. Orbis uses `python3-apt` for inventory and review.
- **PackageKit** handles manual updates on conventional Fedora and Arch Linux hosts. Orbis also recognises CentOS, RHEL, Rocky, AlmaLinux, openSUSE, Manjaro, EndeavourOS, Linux Mint, Pop!_OS, elementary OS and Zorin OS. These require a compatible backend, Python GObject bindings, trusted packages and transaction simulation. Automatic scheduling remains limited to APT. Immutable Fedora systems use their own updater.
- **Arch Linux, Manjaro, EndeavourOS and openSUSE Tumbleweed** require a full upgrade. Orbis offers one when the whole transaction fits the review and the backend can verify it. Otherwise use your distribution’s full upgrade command on the host.

If **Enable system updates** appears, the download button installs the listed tools and their dependencies from the host’s configured repositories. Orbis checks the backend and reloads available updates. Installing the tools is separate from installing OS updates.

1. Open **Package details and exclusions** to search by package or repository, read changes and adjust the selection where supported. **Back** keeps your choices.
2. Select the **Update system** download button to check and install the selected versions.
3. If the package manager requires additional changes, review the list and choose **Include and update** or **Cancel**. Orbis checks the plan again before installation.

A live terminal shows APT output or PackageKit transaction stages. Orbis checks the installed versions after PackageKit finishes. Select **Follow output** to return to the latest lines. Output is a bounded, sanitised tail of the private package job log, available only to operators. The detached host worker continues when the page closes.

The helper accepts trusted installed upgrade candidates, pins exact versions and rejects package removals or changed plans. Services may restart during package installation. APT changes have no automatic rollback; retain an independent host backup. Failed or interrupted jobs require local inspection before another package or core update.

Repository refresh and server restarts require an up-to-date host service. A restart needs a separate review and confirmation. Failed or interrupted package operations require inspection before continuing.
