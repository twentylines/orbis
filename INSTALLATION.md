# Install Orbis

Use the [one-command installer](README.md#install) on a fresh supported Linux host. If only wget is available, run `wget -qO- https://raw.githubusercontent.com/twentylines/orbis/main/install.sh | sh`. On an offline or minimal system without either tool, transfer [install.sh](install.sh) to the server and run `sh install.sh` once online.

The installer checks for curl, CA certificates, Python, coreutils and systemd tools, plus mount and service helpers on APT systems. It installs missing tools from the distribution’s package sources before opening guided setup. The signed Orbis setup handles Docker Engine, containerd, Compose and required host tools. Images are selected as linux/arm64 on a 64-bit Raspberry Pi and linux/amd64 on x86-64.

Use the arrow keys and Enter to choose an option in an interactive terminal. After setup, press Enter to open the dashboard in your local desktop session. On a headless server or over SSH, open the printed address on your device. Standard HTTP port 80 is omitted; a custom dashboard port is included. The initial LAN address is for setup and password sign-in. Passkeys require a configured, trusted HTTPS hostname.

The channel-aware installer offers **Stable** or **Nightly** from verified published releases. If Stable is unavailable, it says so; selecting Nightly requires acknowledgement. No version number is needed. An existing Orbis installation retains its accounts, settings and apps and follows the channel you explicitly select. The installer rejects downgrades and requires the host service for Nightly or returning to Stable. It offers Keep or Fresh when the selected release supports replacing the detected stock Runtipi installation.

Individual releases also provide their own `install-orbis.py`. For unattended channel selection, pass `--channel stable` or `--channel nightly`, with `--accept-nightly` for Nightly.

## Updating from the dashboard

After you confirm an update, Orbis opens the preparation screen. If you refresh after sending the request, the screen checks whether the Host accepted it. During controller restart, the Host serves the update screen through the dashboard’s main reverse proxy and supported managed Tailscale dashboard gateways. You can refresh and keep following the same operation. A dedicated Tailscale gateway needs Docker 28 or later to bind the temporary responder safely to host loopback. On an older Docker host, follow the restart from the main dashboard address or your configured Sentinel portal. Downloads show the bytes received and show a total when the host can verify it. Installation and startup show the current verified step.

If the update also changes Sentinel, the Host updates and verifies Sentinel before restarting Orbis. You can also open the separately configured Sentinel portal to follow progress using your recovery sign-in. Once the dashboard and its job queue are healthy, Orbis opens again with the current session or shows the normal sign-in screen.

After the dashboard authentication upgrade, sign in again on each Orbis address you use. Your account, authenticator codes and passkeys stay intact. Use a passkey on the same hostname where you registered it. Existing apps that require Orbis sign-in may also ask you to sign in again. Orbis gives each approved app its own session when you open it. The Orbis CLI continues to use its existing local credentials.

## Optional Tailscale access

Accept the Tailscale option or pass `--tailscale` when installing or updating Orbis. Once Orbis is healthy, setup can install the signed native Tailscale package on supported Debian and Ubuntu hosts. It uses any existing native installation in place. Tailscale runs on the host as its own systemd service. Follow the native sign-in prompt to join your tailnet, or run `sudo tailscale up` if using the installer without a terminal. See [Tailscale Linux installation](https://tailscale.com/docs/install/linux) for other distributions.

Enable [Tailscale HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) for browser-trusted private addresses. A purchased domain is unnecessary. The installer sets up its private gateway on protected Linux loopback ports and prints the verified Dashboard address when it's ready. The public dashboard proxy keeps its existing configuration.

Orbis checks for an existing native Tailscale installation even when you keep using local access. Open **Settings → Integrations → Native Tailscale** to see the current access method, detected node, and verified Dashboard link. Operators can also check Docker Engine and detected Tailscale containers in **Integrations**. Connect the browser device to the same tailnet and open the private Dashboard address to use Tailscale app links. The Orbis host service prepares and advertises private web routes on eligible tagged devices. Define the listed services and approve this host in the [Tailscale admin console](https://tailscale.com/docs/features/tailscale-services). Orbis checks the approved HTTPS endpoint before offering each launch link.

During private setup, Orbis prepares Tailscale Services for running headless apps with an explicit TCP port already published on a protected host loopback port. Check the installer output for the service names and TCP ports to review in Tailscale Admin. After the host is approved and Orbis verifies the route, open **Private connection** in Apps and copy the address into the app's client. LAN publications and existing Serve mappings retain their own configuration.

For apps that declare a UDP publication, use the installer output to create a separate UDP-only Tailscale Service with the exact listed ports and set [service auto-approval](https://tailscale.com/docs/features/tailscale-services#set-up-automatic-approval) for this host. Managed UDP requires Tailscale 1.104.4 or newer in native Linux tunnel mode, systemd and nftables. Orbis verifies the provider approval and installs a dedicated firewall guard before advertising the service. The guard is reapplied by systemd before Tailscale starts.

Set up remote recovery on a separately enrolled Sentinel Tailscale node. Verify that the tailnet policy grants access only to designated administrators. Keep the emergency key and console or SSH access available for local recovery. Never place Sentinel behind Tailscale Funnel or public port forwarding.

When a dedicated recovery node has been selected in Sentinel's protected Tailscale HTTPS configuration, the guided installer prepares its certificate and prints a separate recovery review. Once the approved transport is running, rerunning the installer can prepare the matching recovery worker review. That step verifies the certificate on the host loopback socket and can run with Tailscale offline. Existing recovery endpoints are preserved.

For a verified installation that still needs recovery, a compatible Sentinel automatically configures localhost recovery HTTPS. The installer can then approve and verify the first localhost route while Orbis and its apps are running. This works without Tailscale. Older Sentinel versions can still prepare a localhost transport review for Root approval. Rerun the same installer release on the same channel to continue the exact setup from its retained workspace. For a different release, use the new review. Trust the exported installation CA on your recovery browser. Recovery sign-in requires worker approval and emergency-key enrollment.

### Local recovery for an interrupted update

Choose **Settings → About → Open Sentinel** to open recovery in a new tab. You can also open `/recovery/` at your Orbis address while signed in as an operator. If one appears, review the version and confirm recovery. Your apps stay installed. Orbis may restart or return to its previous version.

To prepare for a dashboard interruption, open Settings over HTTPS and choose **Save recovery key** under **Offline update recovery**. Save the key, then choose the saved file to finish setup. Keep the file private and separate from the server. Orbis records the fingerprint of the public key. The private key stays on your device. **Replace key** invalidates the old file once you confirm the new copy. **Turn off** revokes it.

If an update stops while the dashboard is offline, open the same secure Orbis address. Select **Open Sentinel**, choose your file and confirm recovery. This works while the update page and Orbis Host are running. The key only authorizes recovery of that interrupted update. It cannot sign you in to the dashboard or the separate administrator portal.

If the update page itself cannot load, the server also provides `orbis recovery`. Older hosts use the full command below. Run it from an administrator terminal on the server or in an interactive SSH session.

```sh
sudo /usr/bin/python3 -I -B /opt/orbis/host-service/orbis-host-service.py --sentinel
```

The updated Orbis Host provides this console without browser enrollment, an HTTPS certificate or a separate emergency key. It can show the last update even when the dashboard is offline. Only an interrupted update offers recovery. Review the version and state before typing `recover`. The Host service must be running. The separate web portal still requires trusted HTTPS and enrollment.

### Optional separate administrator portal

On a prepared server, `orbis recovery enroll` guides the administrator through pairing the local recovery account and confirming an offline copy of the emergency key. Run this during the approved maintenance window with the dashboard and Orbis Host stopped, the installed recovery listener running, and the verified local recovery installation ready. The command leaves services and network bindings unchanged. An active Sentinel collector alone cannot enroll a browser. Keep the key private and separate from the server.

After sign-in is active, **Open Sentinel** opens the separate portal directly on the host. Other computers can use the dashboard recovery controls, an approved Tailscale address or the SSH instructions below. Only Orbis administrators see recovery controls.

### Local Sentinel access over SSH

Save the HTTPS address and keep the emergency key available offline. Use your existing SSH login and the Orbis host’s LAN address. The forward binds only to your browser device's loopback address.

For the localhost portal, the address is `https://localhost:9443/sentinel/recovery/`. On the Orbis host, open it directly. On another device, run the command below after replacing `USER@ORBIS_LAN_ADDRESS`.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:9443:127.0.0.1:9443 USER@ORBIS_LAN_ADDRESS
```

Trust the installation’s exported recovery CA on your browser device and keep the SSH command running while you use the original HTTPS URL. Sign in with the emergency key.

For a dedicated Tailscale recovery portal, reuse its original HTTPS hostname and port. On the Orbis host, temporarily map that hostname to `127.0.0.2` in the local hosts file. On a separate browser device, use the command below with the portal port substituted for `9443` if it differs.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:9443:127.0.0.2:9443 USER@ORBIS_LAN_ADDRESS
```

Temporarily map the recovery hostname to `127.0.0.1` on the browser device. The original HTTPS address lets the browser verify Sentinel’s hostname and certificate. Remove temporary hosts entries after recovery.

## Raspberry Pi and Linux prerequisites

Use **64-bit Raspberry Pi OS or Ubuntu** on ARM64 hardware. A 64-bit kernel with a 32-bit userland is unsupported, as are older 32-bit Pi models. The installer requires a running systemd host. The one-command bootstrap installs Python 3.10 or newer when needed.

On **64-bit Raspberry Pi OS based on Debian 12/13, Debian 12/13, and Ubuntu 22.04/24.04**, the installer prepares missing required Docker Engine, Compose, iproute2 and rsync tools through signed official repositories. A compatible healthy Docker Engine (API 1.44 or newer) and Compose plugin are retained. Other Docker contexts and unsupported systems need their own reviewed setup; see Docker’s official [Debian and Raspberry Pi OS instructions](https://docs.docker.com/engine/install/debian/) or [Ubuntu instructions](https://docs.docker.com/engine/install/ubuntu/).

On **Arch Linux and Fedora**, interactive setup offers to install missing tools, Docker and Compose from configured repositories. If Docker is already installed, setup checks for the Compose plugin separately, even when the daemon is stopped. It can add the plugin and start Docker without requesting a replacement engine. Arch uses a full system upgrade to avoid a partial upgrade. Review the transaction before accepting. Setup also recognises Arch derivatives, the RHEL family, openSUSE, Ubuntu 26.04 and several Ubuntu derivatives. Package availability varies. RHEL-family systems need an existing repository providing Docker CE. If you already have an incompatible engine, update it with your distribution’s tools before continuing.

A compatible local Docker installation and the prerequisites below are sufficient on other supported 64-bit systemd hosts. You can [enable system updates](UPDATES.md#host-operating-system) later from the dashboard. Missing PackageKit tools do not block installation.

For managed APT setup, the installer asks **Continue** before required package changes. Docker services and apps may restart, and Docker manages container networking and firewall rules. An existing engine update retains exact package recovery archives, checkpoints stopped Docker storage and configuration, and checks container, image, volume and network identities before restoring the original restart policies and running set. Shared Kubernetes runtimes, unsupported storage layouts, missing recovery archives or insufficient checkpoint space stop before package replacement with an explanation. Setup does not purge packages, remove app data or perform an operating-system upgrade.

Interrupted setup retains its private journal and recovery files. Rerunning the same installer with the same state directory recovers that transaction before starting another. Recovery before app resume can restore its sealed checkpoint; after apps resume it only finishes forward, preserving accepted app writes. Keep those private files until the installation is verified.

Keep dashboard ports 80 and 443 free, or choose an available port when prompted. Monitoring tools are managed separately in Monitor.

## Inspect an existing installation

With Python 3.10+ and Docker access, run this from an Orbis source checkout on the Docker host you want to inspect:

```sh
python3 scripts/orbis-install-detect.py --docker-context default
```

Use the appropriate context name if Docker is configured with several hosts. The command does not change your selected context.

The JSON report identifies Runtipi and Orbis controllers, their versions and installation paths. It checks Compose ownership, mounted configuration files, managed app storage, reserved container names and Docker-published ports. External bind mounts, named volumes and temporary storage are listed separately. Apps whose owning installation cannot be established remain unassigned for review. Multiple installations require explicit selection. An existing Orbis controller is reported separately from Runtipi.

The command only reads Docker metadata. It does not read environment values, pull images, stop containers, change files or authorize a replacement. Failed or incomplete Docker inspection returns an error instead of reporting an empty server. Host files and ports used by services outside Docker require a subsequent installation review.

A stopped controller remains discoverable while its container exists. If its containers have been removed, its saved files must be checked when choosing the installation directory; `no-controller-found` does not establish that the directory is empty.

## First sign-in

An existing account or saved login session still opens Orbis setup on first use. Confirm the server name and display mode, and choose whether to open server pairing next. Completing setup preserves the account and installed apps. Completion is stored on the server for that account, independently of the inherited welcome flag and browser appearance cache. It persists across browsers, logins and appearance resets.

For replacement requirements and recovery procedures, see the sections below.

## Installer permissions and replacement choices

`docker pull` downloads an image. Detection, a setup screen and replacement require a running installer on the selected Docker host. Reaching a dashboard over HTTP does not provide Docker or filesystem access.

The release installer has two replacement choices:

- **Replace Runtipi and keep data:** preserve accounts, encryption keys, settings, apps, app data and storage mappings.
- **Replace Runtipi and start fresh:** reset Orbis accounts and dashboard preferences while retaining existing app containers and data. Detect those apps again, adopting compatible Runtipi app metadata and listing other Docker workloads as external apps. Retain the previous installation for rollback.

Recognized Runtipi apps need their app/store identity, configuration, overrides and storage mappings to retain managed-app features. A container name or image alone is insufficient to reconstruct them. External app removal must identify the selected app's containers without removing Orbis infrastructure or implicitly deleting persistent data.

Stock replacement requires a matching runtime and a release that supports replacing that stock version. For stock Runtipi 4.10.1, use a compatible Orbis release built on 4.10.1. For stock Runtipi 4.12.0, use a published Orbis release whose notes explicitly list stock 4.12.0 migration. Existing Orbis installations use the reviewed [Updates](UPDATES.md) path. See the upstream [CLI reference](https://runtipi.io/docs/reference/using-the-cli) and [breaking changes](https://runtipi.io/docs/reference/breaking-updates).

The installer needs Docker control plus access to the installation, external data and backup destinations. A host bootstrapper can provide this without a generally privileged container. Docker control on a rootful daemon itself confers host administration privileges; mounting its socket read-only does not restrict Docker API methods. Never publish an unauthenticated Docker API for installation.

A separate host executor must handle the transaction so replacing the dashboard cannot stop its own installer. Separate installations can coexist with isolated ports, container names and data, but the replacement flow must stop the old controller before claiming its resources. Two controllers must never use the same writable database or installation tree.

The Linux installer uses a terminal for discovery, replacement choices and confirmation. The first browser sign-in completes account setup. The executor commands below remain available for reviewed maintenance and recovery.

## Release installer

Releases that include `install-orbis.py` also provide `orbis-installer-manifest.json` and `orbis-installer.tar.gz`. The launcher is bound to that release's source commit, image manifest and archive hash. It checks every packaged file before running the installer. No repository checkout is required; prompts read the terminal even when the launcher is supplied through a pipe.

The supported host is 64-bit ARM64 or AMD64 Linux with systemd, Python 3.10 or newer, a local rootful Docker Engine with API 1.44 or newer, the Docker Compose plugin 2.20 or newer, iproute2 and rsync 3.1.3 or newer. Run with root privileges. The installer accepts an explicit Docker context and refuses remote Docker endpoints for host filesystem operations.

The interactive installer shows an animated Orbis spiral and progress bar. The count tracks completed installation stages; image downloads also show the number of layers ready when Docker provides it. Neither count estimates download percentages. Use `--no-animation` for static progress or `--no-color` to disable colours. `NO_COLOR`, CI environments, unattended runs and piped output use plain progress without cursor animations. Inspection output remains JSON.

App ownership uses Compose working-directory and configuration-file paths mapped through the controller's actual apps mount. This supports relocated apps folders, overridden project directories and older managed containers without app URNs. Core services are classified separately by their Compose project, service and installation root. Names and a managed label alone do not establish ownership. Conflicting or unknown containers block replacement; the error lists names, short IDs and reasons, and `--inspect` includes the complete metadata report. The installer checks again before stopping services.

Apps launched by a separate maintenance tool can also be recognized when their Compose project and app URN agree, their persistent data bind belongs to the confirmed installation, and their local app registration contains valid metadata and Compose configuration. An installed alias may differ from its catalogue ID. Conflicting paths or missing registration still require review.

- For a supported stock installation, the installer offers **Keep** or **Fresh** and shows the selected root, app-container count and private backup location. **Keep** defaults to a controller backup and leaves app containers running. The controller backup excludes app data, media, backups, logs and shared app overrides in `user-config`. The controller, database, queue and reverse proxy pause, so access through the proxy may be interrupted briefly. **Fresh** on stock 4.12.0 defaults to a full stopped-state backup, which pauses managed apps. Stop native and remote processes that can write to the selected storage before the installer proceeds.
- Fresh interactive installs use `/opt/orbis/server` automatically. Use `--root` for a custom location. Setup requires an empty directory and free dashboard ports. Upgrades keep the detected installation in place. Existing ordinary Docker workloads are retained. If another service occupies a dashboard port, interactive setup asks for another port and lets you correct invalid answers; unattended setup reports the applicable `--http-port` or `--https-port` flag. Docker bindings and native IPv4/IPv6 listeners are checked before creating the installation. Setup creates private configuration, PostgreSQL 17, RabbitMQ 4 and Traefik 3.6 using pinned images. Database and queue ports remain private. Migration retains the original database and dependency configuration.
- Successful setup enables the restricted systemd helper and a read-only host-socket mount. The helper provides browser-managed core and host operations. `--without-host-service` explicitly omits those host operations.
- Interrupted initialization records its original source and journal. Rerunning the installer for that root offers recovery. Replacement recovery restores the original installation before activation or finishes the cutover after activation; new-server and helper setup recover forward without restoring over accepted app writes.

Run the public installer with `--help` to see all supported options. Add Python's `-` argument when passing options through the pipe.

```sh
curl -fsSL https://twentylines.github.io/orbis/install | sudo python3 - --help
curl -fsSL https://twentylines.github.io/orbis/install | sudo python3 - --inspect
```

`--inspect` selects Stable by default and writes a single JSON document to stdout. You can select Nightly explicitly. `--json` writes structured phase events and the installation result as JSON Lines. Human progress and diagnostics go to stderr. Use `--no-animation` for static progress and `--no-color` to disable colours. Redirected sessions show each phase and its outcome in plain text.

Preview the terminal presentation locally with `python3 scripts/install-orbis.py --demo install`. The `recovery` and `failure` fixtures exercise their corresponding screens. The demo runs without root, network access or Docker changes.

Private installer and recovery files remain under `/var/lib/orbis/installer` by default. The host-wide Docker setup lock and journal discovery live under `/var/lib/orbis/installer-state/docker-setup`. Preserve the original extraction and both locations when setup is interrupted. A failed controller startup reports its private log and a command to resume the original transaction. A launcher never substitutes a different release silently. Use a release with the required external-network protection for a new controller start.

The default replacement checkpoint is not an application-data backup. Keep your normal app backups. Recovery protects excluded app data, including writes made after the checkpoint. Writable mounts covering both live app data and control-service metadata require review before replacement. For an explicitly requested full stopped-state backup, pass `--backup-scope full`; this also pauses managed app containers. Existing full-backup journals retain their original recovery scope.

An older Orbis beta without that protection must be updated before this installer can recreate its controller to attach the host service. An already healthy, enrolled helper can continue running without a controller restart.

For a read-only inventory from a reviewed source copy:

```sh
sudo python3 scripts/orbis-install.py --manifest MANIFEST.json \
  --state-dir /var/lib/orbis/installer/manual --docker-context default --inspect
```

Unattended replacement additionally requires `--root`, `--mode keep` or `--mode fresh`, `--yes` and `--host-writers-stopped`. Interactive operation asks for the mode and exact installation path. Existing configurations and unsupported versions are never treated as an empty installation.

Managed containers left without a confirmed controller also require ownership review before new setup. The installer preserves them and identifies the unresolved containers instead of treating the host as empty. Compatible Compose layouts use Docker Compose's normalized configuration, including long-syntax and absolute bind mounts for the local database.

## Replace Runtipi and keep data

`scripts/orbis-install-replace.py` operates on a running stock Runtipi installation supported by the selected Orbis release. Run it as root on the Linux Docker host, with Docker Engine API 1.44 or newer and the storage recovery tools described below. Download the published release's `release-manifest.json`, verify it with `orbis-release-check.py`, and pull the exact verified image digest before reviewing replacement. Tags alone are not accepted.

The review verifies GitHub/GHCR release identity, the running controller and persistent Compose configuration. A temporary image probe reads the target's migration files without host mounts, network access or published ports. The installed PostgreSQL migration history must match the reviewed upgrade path. For stock 4.12.0, the installer verifies the recognized stock ledger and converts it under the verified checkpoint. Pending app operations, queued commands, unknown migration hashes and newer databases require review before downtime.

Choose a new private backup and journal outside every storage source:

```sh
umask 077
python3 scripts/orbis-install-replace.py review ROOT \
  --docker-context CONTEXT --manifest MANIFEST.json \
  --backup BUNDLE --journal JOURNAL --backup-scope controller > REPLACEMENT-REVIEW.json
```

After separately stopping native and remote storage writers:

```sh
python3 scripts/orbis-install-replace.py apply ROOT \
  --docker-context CONTEXT --journal JOURNAL --review REPLACEMENT-REVIEW.json \
  --confirm-root ROOT --host-writers-stopped
```

The executor checkpoints the reviewed storage and retains the original controller for rollback. Orbis first boots in hold mode, then verifies resume mode without publishing the dashboard's ports. With the controller scope above, apps keep their existing containers, state and restart policies; the reverse proxy remains stopped during these checks. The persistent override changes the controller image and build identity; custom runtime mounts, network settings and resource limits are preserved. The low-level executor defaults to the legacy full scope when `--backup-scope` is omitted.

Before app containers or public dashboard ports become available, the journal records `committing`. Recovery before that point restores the original controller and verified backup. Recovery after that point finishes installing Orbis, preserving newly accepted app writes. Success removes the stopped original controller, restores service restart policies and records the installation for the host updater. The backup remains private on the host. Installer phase flags are absent from the final controller and persistent Compose override.

For an interrupted or failed operation:

```sh
python3 scripts/orbis-install-replace.py recover ROOT \
  --docker-context CONTEXT --journal JOURNAL \
  --confirm-root ROOT --host-writers-stopped
```

The journal determines rollback or forward recovery. Completed and recovered journals cannot be replayed. Preserve the journal and backup if configuration drift prevents recovery. This executor handles replacement only; the release installer coordinates empty-server initialization and the optional host administration service.

## Replace Runtipi and start fresh

Use the same verified image, private backup and journal as Keep replacement, and obtain independent Root authorization for the exact installation. Fresh on a shared stock 4.12.0 layout requires the full backup used by the following commands. Add `--mode fresh` when reviewing and applying.

```sh
umask 077
python3 scripts/orbis-install-replace.py review ROOT \
  --docker-context CONTEXT --mode fresh --manifest MANIFEST.json \
  --backup BUNDLE --journal JOURNAL > FRESH-REVIEW.json
python3 scripts/orbis-install-replace.py apply ROOT \
  --docker-context CONTEXT --mode fresh --journal JOURNAL --review FRESH-REVIEW.json \
  --confirm-root ROOT --host-writers-stopped
```

Fresh removes controller accounts, their saved dashboard links, workspace preferences and first-use completion markers. It rotates the signing key and clears cached sessions, forward-auth grants and two-factor challenges before account IDs can be reused. It also rotates the stock 4.12.0 CLI key. Create a new administrator after activation. App/store metadata, configuration, encryption seed, app data and storage mappings are retained, so recognized Runtipi apps keep their management features. Other Docker workloads remain available through Docker app discovery.

This mode currently requires the standard writable `state`, `cache` and `.env` bind mounts. Custom account relationships, unknown cache formats, literal Compose signing-key overrides and custom state layouts are refused before downtime. The same recovery command restores the original installation before public activation or finishes the recorded cutover afterward. Keep the private backup and journal.

## Prepare app containers for an installation transaction

`scripts/orbis-install-apps.py` records the exact containers belonging to one discovered installation. The plan includes their identities, definition fingerprints, running states and Docker restart policies. It refuses ambiguous ownership, transient states and containers that would be deleted automatically when stopped.

```sh
python3 scripts/orbis-install-apps.py plan ROOT --docker-context CONTEXT
```

An installer must review that plan before calling `stop` with its exact `reviewId`. `JOURNAL` must be a new file in a private directory owned by the installer user, outside `ROOT`:

```sh
python3 scripts/orbis-install-apps.py stop ROOT --docker-context CONTEXT \
  --journal JOURNAL --review-id REVIEW_ID --confirm-root ROOT
```

`stop` disables automatic restarts for every reviewed app container, then stops the ones that were running. A changed plan is rejected before any container mutation. Docker mount ordering is normalized; changes to mount sources, destinations or permissions still invalidate the review. The private journal is written before changes and survives process termination. Do not repeat `stop` using an existing journal.

App ownership accepts both host Compose directories and the controller's `/data/apps/STORE/APP` paths. The latter must match the app's URN and the controller's apps bind mount. If multiple controllers share that internal path, the host helper requires a unique, canonical app directory containing a regular Compose file. Symlink aliases and unresolved ownership require review; unassigned managed containers are not stopped.

After the original controller has recovered and is healthy:

```sh
python3 scripts/orbis-install-apps.py resume ROOT --docker-context CONTEXT \
  --journal JOURNAL --confirm-root ROOT
```

After a replacement, add `--controller-image ghcr.io/twentylines/orbis@sha256:DIGEST` to require the exact new Orbis image instead. Resume restores the previous running/stopped states and restart policies, including retry counts. It can continue a partially completed stop or resume, but refuses to replay a completed transaction. Missing or replaced app containers, changed definitions, another Docker daemon and an unhealthy controller require review before further actions.

This step neither stops the controller nor proves data is ready for backup. The installation executor must stop the controller and all other writers, cover external storage, take a consistent backup, and prevent the replacement controller from starting app operations before resuming them. Keep the journal until the enclosing installation transaction is accepted or recovered.

## Checkpoint the running installation

The Linux host transaction helper coordinates the original controller, managed apps, database and queue. It requires root, local Docker access and the backup/recovery tools described below. It is a checkpoint and recovery command; it does not yet perform the replacement or reset accounts.

Choose a new `BUNDLE` and `JOURNAL` inside a private directory outside the installation and every external storage source. Review and save the plan privately:

```sh
umask 077
python3 scripts/orbis-install-transaction.py review ROOT \
  --docker-context CONTEXT --backup BUNDLE --journal JOURNAL > INSTALL-REVIEW.json
```

After separately stopping native host processes and remote writers that use this storage:

```sh
python3 scripts/orbis-install-transaction.py checkpoint ROOT \
  --docker-context CONTEXT --journal JOURNAL --review INSTALL-REVIEW.json \
  --confirm-root ROOT --host-writers-stopped
```

The command saves the original container identities, running states and restart policies before any changes. It disables automatic restarts, stops the controller before apps, then stops the queue and database. It captures and verifies all reviewed storage. Success leaves those containers stopped and the journal at `ready`.

To recover, including after an interrupted stop or copy:

```sh
python3 scripts/orbis-install-transaction.py recover ROOT \
  --docker-context CONTEXT --journal JOURNAL \
  --confirm-root ROOT --host-writers-stopped
```

Recovery quiesces the reviewed writers again, restores a completed verified checkpoint when available, starts the original services and running apps, checks controller health, and restores their restart policies. Originally stopped or never-started apps remain so. An interrupted recovery can continue; a completed one cannot be replayed. Container replacement, definition changes, unreviewed policy changes, a different daemon or a damaged completed backup cause a refusal. Keep the private journal and backups when a command fails. An interrupted native copy retains the installation lock until it exits, so recovery cannot race it.

An incomplete backup from a failed checkpoint is never used for restore. No replacement or reset has occurred at that stage, so recovery can restart the original services. This helper requires the original containers to remain present. Use the replacement executor above for a controller cutover or the release installer to initialize an empty server.

## Capture installation storage

The source includes a Linux host helper for collecting the installation tree, external bind-mounted directories and files, and accessible local Docker volumes into one private backup. Nested sources are copied once. Temporary filesystems, kernel/device mounts, the Docker control socket and read-only host timezone inputs are excluded.

Run as root on the Docker host. `BUNDLE` must be a new destination in a private directory outside every source. Save the review privately:

```sh
umask 077
python3 scripts/orbis-install-storage.py review BUNDLE \
  --root ROOT --docker-context CONTEXT > REVIEW.json
```

The installation executor must stop every reviewed core and app container and disable its restart policy before capture. Other containers with writable mounts over these sources must also be stopped with restarts disabled. Native host processes and remote storage writers require separate review and shutdown; Docker metadata cannot prove they are quiet.

```sh
python3 scripts/orbis-install-storage.py capture BUNDLE \
  --root ROOT --docker-context CONTEXT --review REVIEW.json \
  --confirm-root ROOT --host-writers-stopped
python3 scripts/orbis-install-storage.py verify BUNDLE
```

Capture rechecks Docker identities, mount definitions, nested host mounts, source identities and writer states. It verifies copied bytes, ownership, permissions and nanosecond timestamps, and rereads the sources after the collection finishes. New Linux collections also seal extended attributes, ACLs and hard-link groups within each resource. Hard links crossing resource boundaries or pointing outside the collected storage require manual review and are refused before copying. A controller's Docker socket must match the selected local context. Data files and directory entries are flushed before publishing verification records. A changed source, restarted writer, missing resource or failed copy leaves an incomplete backup. Verification works independently of the original source paths and rejects incomplete or changed backups.

## Recover installation storage

The source includes a separate stopped-writer recovery helper. Run it as root on the Linux Docker host with rsync 3.1.3 or newer, built with ACL and extended-attribute support. Every writer must remain stopped with automatic restarts disabled, including native processes and remote storage clients.

Review recovery against the original root and Docker daemon, then save that review privately:

```sh
umask 077
python3 scripts/orbis-install-restore.py review BUNDLE \
  --root ROOT --docker-context CONTEXT > RESTORE_REVIEW.json
```

The review binds the backup, destination identities and current container definitions. `extendedMetadataSealed` reports whether the collection includes the newer attribute and hard-link seals. Older collections still verify the fields recorded when they were created.

Restoration replaces the contents of the reviewed resources with the backup, including removing files created afterward. `RESTORE_JOURNAL.json` must be outside every destination and the backup:

```sh
python3 scripts/orbis-install-restore.py restore BUNDLE \
  --root ROOT --docker-context CONTEXT --review RESTORE_REVIEW.json \
  --journal RESTORE_JOURNAL.json --confirm-root ROOT --host-writers-stopped
```

After an interruption, inspect the private journal and confirm that writers are still stopped. Use the same command with `recover` instead of `restore`. Recovery replays and verifies every resource; it does not trust previously completed resource indexes. A completed journal cannot be replayed.

The helper preserves file-mount inodes, restores directory contents and metadata, and checks the restored data before completing its journal. It neither starts containers nor replaces the controller. Hard links spanning separate resource roots are not reconstructed; the complete migration executor must handle that topology before using this helper for such installations.

The enclosing installation executor handles database and queue shutdown, controller replacement, selective reset and rollback while writers are stopped.

## Controller hold and resume modes

`v0.1.0-beta.63` and later include the `orbis.installation-state.v1` controller protocol. The release manifest and image label declare this capability. An executor must verify it before relying on hold or resume mode.

Set both `ORBIS_INSTALLER_TRANSACTION` to a UUID v4 and `ORBIS_INSTALLER_PHASE` to `hold` or `resume` in the container environment. Incomplete or invalid input prevents startup. These values are captured before loading saved environment files; a saved file cannot release a held process. Changing the phase requires recreating the controller. There is no HTTP operation to release it.

In `hold`, the controller runs database migrations but skips app bootstrap, queue consumers and publication, scheduled jobs, task recovery and metric collectors. API requests receive `503 ORBIS_INSTALLATION_IN_PROGRESS`, except read-only health and installation status requests. `GET /api/installation/status` reports the phase and transaction ID. A healthy held container is not a completed installation.

Hold mode is not a read-only preview: startup can write migrations, generated environment files, logs and configuration defaults. Take and validate the enclosing transaction's rollback backup before starting the replacement controller, and keep all other writers stopped.

In `resume`, pending restores prevent startup. App queue consumers remain disabled while the controller checks for pending app commands or another consumer, prepares its services and reconciles app status. It checks the app queue again before enabling app commands. Pending app messages are preserved and cause startup to fail; the installer must recover or review them rather than purge them. Resume skips automatic app restarts and global network pruning so the independent executor can preserve the reviewed containers and their running states.

## Detected Docker apps

`v0.1.0-beta.63` and later include a **Docker apps** section in Apps.

Containers belonging to a Compose project are grouped using their project and configuration location. Other containers appear individually. Orbis infrastructure and apps already registered in the Orbis library are excluded from this list. Runtipi-labelled containers without an imported app record are identified as needing import; this list does not reconstruct missing Runtipi configuration from an image name.

Uninstall opens a review of the exact containers and their persistent storage. The server requires authentication and the matching review fingerprint, rechecks container membership and definitions, stops the selected containers, and removes them without force or volume deletion. Bind-mounted files and named or anonymous Docker volumes are retained. Files stored only in a container's writable layer are removed with the container. Automatically removed containers are currently blocked because Docker may remove their anonymous volumes when stopped.

Progress appears in Tasks with the app name. A private operation record is stored under `state/orbis-docker-apps/`; it includes container identities and retained storage, not environment values. Interrupted removals are not replayed automatically. Refresh the app list and review any remaining containers before retrying. Other tools can recreate a removed app, so disable any external deployment automation separately when retiring it.

### Adopt a matching catalogue app

From **Apps → Docker apps**, an operator can choose **Adopt** and explicitly select an available Runtipi-format app by its `app-id:store-id`. Enter the original settings and secrets in the catalogue install form and disable proxy exposure if the original uses a direct port. Orbis prepares the normal catalogue package with its containers stopped. Check Tasks for preparation to finish.

| Source | Supported mapping |
| --- | --- |
| One Docker container | One catalogue service with the same registry repository, resolved image and runtime settings. Docker must attach the source to its own local bridge. |
| A complete Compose project with up to eight services | A one-to-one service mapping in the selected catalogue package, including the database image and private DNS aliases. The original stack uses one dedicated local bridge. |
| Writable local bind directory or standard Docker volume | One dedicated, empty bind directory in the installed catalogue app, at the same path in the container. The copy preserves file content, modes, numeric UID and GID, and modification times to the second. |
| Unmatched or partly matched apps, incompatible databases, shared writers, writable-layer changes, external networks or proxy routing | Keep the workload external. Move the data into dedicated local storage or arrange a separate migration if compatibility cannot be established. |

Supported copies contain regular files and directories. File binds, links, special files, remote volume drivers, privileged containers, and packages with install migration scripts require a separate migration. Use a rootful local Linux Docker Engine without user remapping. The operation accepts up to 16 independent directories.

Before approving the review, take a restorable backup, save the original restart policies, stop the original app cleanly, disable its Docker restart policy, and stop all other writers and deployment automation. Compare the service, image and storage mappings with the original. Orbis rechecks the daemon, source definitions and selected package before publishing. Both deployments stay stopped while data is copied and verified.

The original containers and persistent data are retained. If copying is interrupted, reopen **Adopt** on the same Docker app to resume the approved operation. A pending copy can be cancelled before data is published. Once publishing begins, keep both deployments stopped and retry the same review. Preserve the adoption record in `state/orbis-app-migrations/docker-adoptions/` and the verification files in the managed app's data directory.

After verification, open **Installed apps** and start the catalogue app. Check its original accounts, settings and data before retiring the external deployment. Future releases use the catalogue app's normal update flow. Returning to the original after the managed app has accepted writes requires a separate transfer of that newer data.
