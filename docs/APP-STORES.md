# App stores and recovery

Orbis keeps the Runtipi repository format and installed-app identities. Store operations must preserve the working catalogue and installed application state when Git or storage fails.

## Catalog formats

Orbis supports its existing Runtipi-format catalogs and a supported subset of Umbrel catalogs. Existing stores and installed application identities stay separate.

To browse the official Umbrel catalog, open **Settings → Store**, choose **Add Store**, and enter a name such as `umbrel` with `https://github.com/getumbrel/umbrel-apps` as the repository URL. Refresh the catalog after adding it. Adding a catalog does not install its apps.

Each Umbrel app is checked before installation and again when its package changes. If the package changes after you open its page, reload the page to review it before installing. An app that Orbis can run uses the normal install, update, backup and uninstall flow. An app that it cannot run is left out when you browse the store. Searching for its name still finds it, and its details list every reason.

Orbis reads Umbrel packages as data and never runs their scripts. It supports:

- Package formats 1, 1.1, 1.2 and 2.
- Extra ports, except 22, 80 and 443, which the server uses itself.
- Sign-in exceptions for exact paths and everything below a path. Addresses that some servers rewrite, such as `/api/../admin`, always need the sign-in.
- Apps that need HTTPS. Their web pages are only reachable through a local or public domain.
- The shared downloads folder, which is `media/downloads` on Orbis.
- `exports.sh` files that only contain constants and generated secrets, and hooks that only prepare folders of the app.
- Settings files next to the Compose file. They are stored in `data/umbrel-files` of the app and keep your changes when the app is updated.

Orbis refuses apps that need privileged containers, devices, extra rights, the network of the server, folders outside the app, links in their files, other Umbrel apps or other setup scripts. Graphics cards are not passed to Umbrel apps. Apps that can also run on the processor say so in their description.

Where Umbrel would show a generated password, you choose one during installation. Passwords that an app always starts with are part of its description. If an update needs such a password for the first time, Orbis creates one and shows it in the settings of the app.

The app description lists extra ports and paths that bypass Orbis sign-in. It also lists shared folders, which the app backup does not include. If an update adds any of these permissions, review the new access on the app page and choose **Allow and update**. This approves only the package and permissions shown. Automatic updates and Update all skip that app and continue with the others.

Apps that rely on Umbrel's sign-in require the Orbis sign-in and an Orbis proxy route, and direct access to their web port is disabled. Tailscale addresses have no sign-in exceptions. Existing Orbis app stores continue to use their current configuration and routing.

To see what a store loses and why, run `bun scripts/umbrel-catalog-count.ts <clone of the store>` in `packages/backend`. With `--compose <empty directory>` it also writes every generated Compose file there and checks it with Docker Compose, without starting anything.

## The same app in several stores

The Store shows an app once, even if several stores offer it. It shows the source that is installed, else one that can be installed on this server, else the first in the order of the stores, with Runtipi-format stores before translated ones. If the server can install the app from more than one store, the app page has a switch above Install. If only another store's version can be installed, the page names that store with a link. Filtering by one store shows that store as it is. Stores with the same name show their short id as well.

Two apps count as the same when their id or name is equal and the code owner, website or author agrees, or when id and name are both equal and the stores name nothing that can be compared. Every app of a group must match every other one. `packages/backend/src/modules/marketplace/app-sources.ts` holds a short table of apps that stores call by different ids. Apps that look the same but cannot be matched safely stay separate and show the name of their store. Installed apps never change their store. A new install stops if its store was turned off or replaced by another repository since the page was opened.

## Behavior

- A new store clones into a private staging directory. Its catalogue is published only after Git finishes successfully. Failed staging is removed before another operation may use that repository.
- Refresh fetches remote data before changing the checked-out branch. A failed fetch keeps the previous branch and catalogue. Checkout failure attempts to restore the previous branch and files; automatic full source rollback is not implemented.
- Creation/removal decisions and app installation reservations share the store lock. Queued refreshes reload the current store row, skip deleted/disabled stores, and use its current URL.
- Removal is rejected while apps remain installed or when it would remove the last store. A filesystem removal failure returns an error and keeps the row for retry. Already absent cache files permit an idempotent metadata removal retry.
- Add, Edit and Delete dialogs retain entered values and show translated inline errors after rejection. A retry uses the same open dialog. Only a successful response shows a success notice.

## Network limits

Clone and fetch run the system `git` with one ten-minute deadline each. A transfer that receives nothing for 30 seconds is aborted. Both download only the latest commit of one branch, without tags.

Only HTTP and HTTPS addresses are accepted, including custom homelab ports and redirects. File, SSH and external Git transports are disabled, repository hooks never run, and system or user Git configuration is ignored. Git never prompts for a password.

The repository lock stays held until Git has finished and its staging files are gone. An Orbis shutdown stops a running download, which starts again later. Lock files left by a power cut are removed before the next fetch.

These limits are internal constants. There is no browser setting that can disable them.
