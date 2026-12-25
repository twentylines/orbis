# Command line and Sentinel

Orbis on the server is one small program. It runs three services: **Host** reads the hardware, installs updates and runs the AI tool behind Ask Orbis, **Sentinel** serves the recovery page, and a guard carries out what Sentinel is asked to do. None of them needs the dashboard, its database or each other's health to work. They are always updated together with the dashboard.

## Commands

Run these on the server. Commands that change something ask for `sudo`.

| Command | Effect |
| --- | --- |
| `orbis` | Start or resume Orbis |
| `orbis suspend` | Free memory until someone opens Orbis |
| `orbis shutdown` | Stop Orbis |
| `orbis restart` | Restart the dashboard and repair stopped services |
| `orbis status`, `orbis url`, `orbis version` | Show services, address or installed release |
| `orbis doctor` | Look for problems and say how to fix them |
| `orbis update` | Install the newest release. Add `--check` to only look |
| `orbis update VERSION` | Install one release. Add `--older` to go back to an earlier one |
| `orbis install` | Install or repair Orbis. Add a file name to install from an `.orbis` file |
| `orbis network` | Show where Orbis listens. Add `port=8080`, `https=8443` or `listen=0.0.0.0` to change it. If the new place does not work, the old one comes back |
| `orbis channel NAME` | Choose `stable` or `preview` |
| `orbis backup` | Save everything in one file. Add `--media` for media, `--output FILE` for the place, `--local` for no password |
| `orbis backups`, `orbis restore FILE` | List backups, or go back to one |
| `orbis logs NAME -f` | Follow the log of `core`, `proxy`, `database`, `host` or `sentinel` |
| `orbis reset-password` | Choose a new operator password |
| `orbis apps` | List installed apps and their IDs |
| `orbis app start ID` | Also `stop`, `restart` and `backup` |
| `orbis app update ID` | Update one app. Add `--no-backup` to skip the backup |
| `orbis app update all` | Update every app that has an update |

**Stopping Orbis never stops your apps.** Shutdown, restart, suspend, updates and repairs leave them running. After a shutdown, apps answer only on their own ports, because the proxy is stopped too.

Shutdown and restart always win. They end a stuck update or command instead of waiting for it.

## Ask Orbis

Ask Orbis uses Claude Code or Codex if it is installed on this server and someone is signed in to it. It is off until you switch it on under Settings, Integrations. While it is off, Orbis neither looks for these tools nor starts them, and switching it off ends answers, keys and open suggestions.

You choose whose tool answers. Orbis lists the accounts that have one and never picks one by itself. It accepts a tool only if an administrator installed it for everyone, or if its file matches the checksum that its maker publishes for that version. It remembers the file and checks again when it changes, so the tool can update itself, but nothing else can take its place. This check needs the internet.

Host starts the tool for one answer, as the account you chose and never as root, and it ends with the answer. What it starts is a checked copy in `/var/lib/orbis/assistant` that no account can change. Switching Ask Orbis off removes it. The tool runs in an empty home that disappears afterwards, with only its own sign-in in it. If the tool renews that sign-in, Host checks the new one and saves it for the account. The tool has no network of its own: it reaches Orbis and the addresses of its company through Host, and nothing else on the server, your network or the internet. If Host cannot lock a tool in like this, it does not start it.

The tool sees only what Orbis shows it. Orbis hides passwords, keys and private parts of addresses where it recognises them. An app can still write something private into its log in a way that nobody can recognise. The tool changes nothing until you confirm it, and the confirmation lists everything that would happen, including the settings that nobody named. If the app was installed again, or anything on the list changed since, nothing happens and you have to ask again. Your questions and what it looks up go to the company behind the tool. AI apps that you connect with a key cannot use the parts that need such a confirmation.

## Sentinel

Open `/recovery/` on your Orbis address. It works while the dashboard is broken, updating, suspended or stopped, and needs no other address, port or certificate.

Unlock it with the password of your operator account, and your two-factor code if you use one. From there you can restart, suspend, stop or start Orbis, stop an update or take back an interrupted one, switch to another version, reset or uninstall Orbis, and restart or turn off the server. Stopping an update brings back the version you had. Each of these only applies to the update you see: if another one began since, nothing happens and the page shows that one.

A reset without the dashboard can keep or remove the accounts. If the database cannot be opened, it says what will be lost first and keeps the old one in the data folder. Accounts that were removed still open Sentinel until the dashboard works without them. Erasing apps and their data needs the dashboard, because only it knows what belongs to each app.

A reset or uninstall ends a restore, backup or installation that is running, and says so before you confirm. If anything else began since, nothing changes. During a restore you need the password from before it.

If the proxy itself is down, Sentinel answers on the same ports until it is back.

A suspended Orbis can be woken by anyone who can open its address. Signing in is still required.

If the server cannot be reached at all, sign in to it and run `orbis`.
