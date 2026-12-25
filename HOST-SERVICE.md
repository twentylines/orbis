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

Ask Orbis uses Claude Code or Codex if it is installed on this server and someone is signed in to it. It is off until you switch it on under Settings, Integrations. Host starts the tool for one answer, as the account that is signed in and never as root, and it ends with the answer. The tool sees no files, commands or web pages of this server, only what Orbis shows it, and it changes nothing until you confirm it. Your questions and what it looks up go to the company behind the tool. If Host cannot lock a tool in, it does not start it.

## Sentinel

Open `/recovery/` on your Orbis address. It works while the dashboard is broken, updating, suspended or stopped, and needs no other address, port or certificate.

Unlock it with the password of your operator account, and your two-factor code if you use one. From there you can restart, suspend, stop or start Orbis, stop an update or take back an interrupted one, and restart or turn off the server. Stopping an update brings back the version you had. Each of these only applies to the update you see: if another one began since, nothing happens and the page shows that one.

If the proxy itself is down, Sentinel answers on the same ports until it is back.

A suspended Orbis can be woken by anyone who can open its address. Signing in is still required.

If the server cannot be reached at all, sign in to it and run `orbis`.
