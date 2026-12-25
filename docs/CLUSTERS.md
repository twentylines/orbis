# Server clusters

A cluster has one admin server and up to 12 member servers. Apps and their data remain on the host where they run. The admin server collects status and app inventories, and sends signed app and update requests to members. Member servers cannot issue commands to the admin or to one another. The admin server also sends its members the list of its own apps, so that these can be opened from there.

## Pair a server

1. Install a cluster-capable Orbis build on both hosts. Existing Runtipi installations need to be migrated first.
2. On the control host, open **Settings → Cluster**, name the cluster and create it. This host becomes the admin server.
3. On the joining host, open **Settings → Cluster** and generate a pairing code. Codes expire after five minutes and can be used once.
4. On the admin server, choose **Pair a server** under **Settings → Cluster**, then enter the joining host's address and code. Give it a recognizable name.

Use HTTPS with a certificate the admin server trusts. Existing HTTP pairs on private networks can exchange signed app lists. HTTP leaves the contents visible to anyone who can observe the connection. Pairing supports RFC 1918 IPv4, the 100.64.0.0/10 shared address space used by private VPNs, and IPv6 unique local addresses. Loopback, link-local, public and IPv4-mapped IPv6 targets are refused. DNS resolution is pinned for each connection; redirects are refused.

The server switcher appears beside logout once another server is paired. Its rack selector offers individual servers and **All servers**. Home, Apps, Store, Monitor and Updates then show the chosen server. With **All servers**, Apps lists the paired servers below the apps of this one, and Home shows all apps together with the state of every server. Desktop launchers retain separate identities for identical apps on different hosts; phones use ordinary links.

Browse the rack objects directly in Monitor under **All servers**. Hover to spread the cases, drag or swipe to bring another server forward, then click or tap its case to select it. With a keyboard, use Left/Right to browse and Enter to select. The topbar switcher opens the same 3D rack, including an **All servers** case for merged views.

## Open apps

Apps of a paired server open like own ones: from Apps, Home, search and the page of the app. They can also be pinned to Home. This works in both directions. A member sees the apps of its admin server; members do not see each other's apps.

- Every signed-in account on a member can see the admin server’s app names, states, versions and addresses. Guests cannot see them. App settings and passwords stay on the server that runs the app. Only operators on the admin server can send commands.
- The admin server offers its list every minute and when apps change. It sends the list only after a fresh signed reply from the current member asks for it. An older member can still return its own list over trusted HTTPS.
- The member keeps the list and last contact time across restarts. After four minutes without contact, the apps show as offline and cannot be opened. Leaving or renewing the pairing makes the old list unavailable immediately.
- On Tailscale, Orbis uses only private routes on the same tailnet. From a public dashboard, Orbis uses HTTPS and avoids LAN addresses. An app can have its own public address even when its server’s dashboard is unreachable. Orbis asks before opening an unfamiliar host. Check the address before continuing. This browser remembers approval for that server and address, including the port.

## Manage apps

Open an app of a paired server to start, stop, restart, update or uninstall it from the admin server. The command goes through that server's own app operations, with the same checks and the same backup before an update. The admin server's Task centre shows its progress, its result and the reason of a failure. App settings and backups stay on the server itself; **Settings on** and the server's name in the menu of the app opens them there.

- A command is sent once, and the paired server writes its identifier down before it begins. When the answer is lost, the admin server asks for the result and never sends the command again.
- When the paired server cannot be reached at all, the operation fails at once and nothing was changed.
- When the connection is lost halfway, the operation stays “Awaiting confirmation” until the paired server answers again. Nothing is reported as completed before that server confirms it.
- **Show logs** reads the newest container output of a running app, at most 1,000 lines and 256 KB, and refreshes it while it is open. Only an operator on the admin server can read it.
- A paired server with an older Orbis does not offer these actions. Update Orbis there first.

## Install apps

Select a paired server through the rack in **Store** to browse its catalogue without leaving the admin dashboard. Opening an app loads that server's configuration form. **Change server** opens the rack selector to choose where the app will run; the form then uses the target host's app version, network settings and port allocator.

When switching hosts, the app is matched by its configured store origin and branch rather than by a host-specific store identifier. The store must already be enabled on the target host. Orbis checks architecture, form values and app settings on that host, and refuses to overwrite an existing installation. The Task centre of the admin server shows the progress and result of the installation, as for the other app actions. A server with an older Orbis installs the app too, but only shows the result itself.

## Updates

**Update all apps** queues available, non-ignored app updates with backups on the servers that are online. The admin server's Task centre has one entry for every app of a paired server, with its result and the reason of a failure. A queued request is not a completed update. A server with an older Orbis only shows the results in its own Task centre.

Orbis updates have their own changelogs and review step. Each host must have Orbis Host running and a healthy installation. Review creates a separate snapshot plan per eligible host. **Update all servers** applies only those reviewed plans, with member requests first and the admin request last. The admin is skipped if a member request fails. A lost connection does not prove failure: inspect the host's update job before retrying.

Host operating-system packages retain their separate local update workflow. Pairing does not grant arbitrary shell execution or access to another host's Docker socket.

## Permissions and recovery

Cluster setup, pairing, removal, installation, app and update commands and app logs require an operator browser session on the admin server. A joining host must also be authorized locally before it can produce a code. Paired requests use distinct per-member secrets, signed bodies, short timestamp windows and persistent replay protection. Codes and secrets are never included in the dashboard response. The private configuration is `state/cluster.json` in the Orbis data directory; include it in private backups and never publish it.

Remove a member from the admin server while it is reachable. Removal revokes trust on the member before deleting the admin's record. An offline revocation fails visibly and can be retried. The recovery option **Forget unreachable server** deletes only the admin's record; leave the cluster locally on that member to revoke its saved trust as well. Local host accounts remain available for recovery and are not shared across the cluster.

Pairing does not move workloads, merge storage or make applications highly available. Remote app settings, app backups and detected-container uninstall open the host's own dashboard; they are not silently applied to the admin server. Keep the admin reachable to use merged views. Each member continues running its existing apps if the admin is offline.
