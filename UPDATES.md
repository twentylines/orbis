# Updates

Open **Updates** from the dock. Orbis, apps and the operating system are updated separately.

## Orbis

The Orbis card shows the installed release, the newest one and what changed. Select the download button, then **Update**. A downloaded release needs no internet to be installed, and only the release you reviewed is.

An Orbis update works like a computer's: Orbis shuts down, the update is installed, and Orbis starts again. This takes about 15 seconds after the download. Apps keep running. The page shows the progress and reopens by itself.

Before anything changes, Orbis checks the signature of the release and saves the database and settings. If the new release or its recovery page does not start correctly, the previous version comes back with its data and the page says why. This also happens after a power cut.

On the server, `orbis update` does the same. If an update from the browser is not possible, run the [install command](README.md#install) again. It updates too, and keeps everything.

### Release channels

**Stable** receives finished releases. **Preview** also receives early builds, which can have unfinished parts. Every preview has a build number, made of its date and a letter when there is more than one that day: `261224`, `261224b`, `270108`. The higher build is the newer one, and a finished release comes after all of its previews.

Choose the channel in Settings or with `orbis channel`. To leave Preview while running an early build, choose **Stable** and confirm the install. This is possible once there is a stable release. The channel changes once the stable release runs.

### Going back

Open Sentinel and choose **Switch version**. Settings > Updates links to it. On the server, use `orbis update VERSION --older`. Both also work while the dashboard is down.

Releases are listed back to the first Orbis Preview. A release that may not read your current data says so first. Orbis saves your data before going back as well, and returns to the version you had if the older one does not start. Going back pauses automatic updates, unless it fails.

Without internet, Sentinel says so and offers the releases that are still on the server.

### Warnings

- **Critical update**: the release closes a security hole.
- **Critical vulnerability**: the installed release has one.
- **Deprecated build**: updates from the installed release may fail.

Release maintainers name a release with `<!-- orbis-release-name: Orbis Preview -->` and set the first warning with `<!-- orbis-update-priority: critical -->`, both at the start of its notes in `releases/`. The other two are set per release in [build-status.json](build-status.json).

## Applications

Available app updates use each app's configured store and existing installation identity. Open an app update to review its configuration and store release notes, or choose **Update all** to update the available apps. The interface reports when a store supplies no changelog. Refreshing app stores does not update Orbis.

In a cluster, Orbis releases are listed separately by server. **Update all Orbis** updates member servers before the admin server and stops on a failed member acknowledgement. **Update all apps** is a separate action.

## Host operating system

Orbis and application updates work independently of the distribution’s package manager. On hosts that manage packages externally, use the distribution’s own tools for OS updates.

- **Debian, Ubuntu, Raspberry Pi OS** and their relatives are updated with APT.
- **Fedora, RHEL, Rocky, AlmaLinux, CentOS, Arch, Manjaro, EndeavourOS, CachyOS and openSUSE** are updated through PackageKit.
- **Arch and its relatives, openSUSE Tumbleweed and Slowroll** can only be updated as a whole. The confirmation counts every update, even when Package details shows only the first 1,000. If Orbis cannot do that, use the distribution's own command.
- Systems that are replaced as a whole, such as Fedora Silverblue, use their own updater.

**Update system packages automatically** in Settings installs updates once a day. It works with APT, and with PackageKit on Fedora, RHEL and its relatives, and openSUSE Leap. Systems that are only updated as a whole have no schedule, and Settings says why. A scheduled update never removes packages except the oldest kernel that a new one replaces, never restarts the server, and waits while Orbis or an app is busy. If the package lists cannot be refreshed or the plan is refused, nothing is installed and Orbis tries again the next day. If an installation fails, the schedule turns itself off and shows the reason.

If **Enable system updates** appears, the download button installs the listed tools and their dependencies from the host’s configured repositories. Orbis checks the backend and reloads available updates. Installing the tools is separate from installing OS updates.

1. Open **Package details and exclusions** to search by package or repository, read changes and adjust the selection where supported. **Back** keeps your choices.
2. Select the **Update system** download button to check and install the selected versions.
3. If the package manager requires additional changes, review the list and choose **Include and update** or **Cancel**. Orbis checks the plan again before installation.

A live terminal shows APT output or PackageKit transaction stages. Orbis checks the installed versions after PackageKit finishes. Select **Follow output** to return to the latest lines. Output is a bounded, sanitised tail of the private package job log, available only to operators. The detached host worker continues when the page closes.

The helper accepts trusted installed upgrade candidates, pins exact versions and rejects package removals or changed plans. Services may restart during package installation. APT changes have no automatic rollback; retain an independent host backup. A failed package update never blocks an Orbis update or a restart.

A restart of the server is asked for separately.
