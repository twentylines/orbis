# Persistent application operations

The Task centre records the Orbis app lifecycle queue's install, start, stop, restart, update, backup, restore, reset, uninstall, and configuration commands. A request is recorded when published, marked running after its app mutex is acquired, and settled from the worker's actual result. A queue delivery error is “Awaiting confirmation,” because a timeout cannot prove that the operation failed. On restart, unresolved records become “Interrupted” until Orbis has settled the operation.

The authenticated `GET /api/tasks` endpoint returns the last 300 records retained for up to 30 days. Records are stored atomically in `/data/state/orbis-tasks/history.json`, with a private directory and mode 0600 file. They contain the request ID, app identity, action, phase, and timestamps.

## Failed tasks

A failed task also keeps its reason, up to 600 characters, and the last lines of the app containers that failed, up to 3000 characters. Passwords, tokens and every private value set for the app are replaced with `[hidden]` before anything is saved. Configuration forms, credentials and backup filenames are never recorded. When the history grows too large, the oldest logs are dropped first. Records without a reason, from an older Orbis, stay readable. Only operators see the reason and the log, in the history and in live messages. Other accounts see the outcome.

**Try again** is offered for install, start, stop, restart, update, backup and uninstall. It appears on the latest attempt only, and only while the app is in a state the action fits. Orbis checks the app again and sends a new request, which goes through the same checks as any other. An update that is tried again saves a backup first. Install and uninstall open their dialog.

A failed install is undone completely. The values entered for it stay in the memory of Orbis until it restarts, so the install dialog can show them again to the operator who entered them. They are never written to disk. When they are gone, the dialog opens with its defaults.

Backups, updates and the download of an install can be cancelled from their task until Orbis starts to change the app.

## Updates and backups that were cut off

A power cut, a crash or an error can end an update or a backup in the middle. Orbis then settles the app by itself after the restart and tries again, at the latest every five minutes, until the app is free:

- A backup that was cut off is ended. The app and its data were not changed, and an app that ran before runs again.
- An update that had not started the new version goes back to the version before. Conversions of the data that had begun are undone.
- An update whose new version runs properly is finished.
- An update whose new version ended, keeps restarting or was never started goes back to the version and the data from before, right after the attempt. This needs the backup made before the update and an app without Docker volumes. The state the new version left is saved as a backup first.

Its task ends as failed or completed with that reason, and can be tried again. Every step can be repeated, so another cut only means that it is done again.

In all other cases, such as a new version that runs but is not healthy, only a person can decide. The app page and the task then offer the choices:

- **Go back to the version before** saves the present state as a backup and then restores the version and the data from the backup made before the update. Without such a backup only the version goes back and the data stays as it is, or, if the update had already converted the data, the choice is not offered. Data in Docker volumes is not part of backups and always stays as it is.
- **Keep what is there** ends the update and leaves the app and its data as they are.

The task and the app page keep the reason why the update failed. A choice that fails says why and can be made again. If the new version starts working in the meantime, Orbis finishes the update by itself. Until then, stop and uninstall work, and other actions of this app say that the update is not finished.

An install that was cut off before the app started is undone after the restart, and can be made again. If the app may have started, its files stay, and its task says to uninstall the app and install it again.

## Limits

Storage failure does not stop application operations. The service continues in memory and the Task centre warns that persistence is unavailable. A corrupt saved file is preserved rather than overwritten. The workspace, top system bar, and Task centre share one browser query, suspended in background tabs. Command completion and Docker application health are distinct readings.

The home workspace's former standalone storage slot is now Recent operations; storage readings live inside System status. The saved widget ID remains `storage` for compatibility with older appearance exports. Existing custom layouts still use the editable grid; the default layout places recent operations beneath the launcher alongside System status.

Core OTA and host package transactions retain their separate durable host-service journals in Update Center. Combining those journals into the Task centre and actor attribution remain outstanding.
