# Persistent application operations

The Task centre records the Orbis app lifecycle queue's install, start, stop, restart, update, backup, restore, reset, uninstall, and configuration commands. A request is recorded when published, marked running after its app mutex is acquired, and settled from the worker's actual result. A queue delivery error is “Awaiting confirmation,” because a timeout cannot prove that the operation failed. On restart, unresolved records become “Interrupted” until Orbis has settled the operation.

The authenticated `GET /api/tasks` endpoint returns the last 300 records retained for up to 30 days. Records are stored atomically in `/data/state/orbis-tasks/history.json`, with a private directory and mode 0600 file. They contain the request ID, app identity, action, phase, and timestamps.

## Failed tasks

A failed task also keeps its reason, up to 600 characters, and the last lines of the app containers that failed, up to 3000 characters. Passwords, tokens and every private value set for the app are replaced with `[hidden]` before anything is saved. Configuration forms, credentials and backup filenames are never recorded. When the history grows too large, the oldest logs are dropped first. Records without a reason, from an older Orbis, stay readable. Only operators see the reason and the log, in the history and in live messages. Other accounts see the outcome.

**Try again** is offered for install, start, stop, restart, update, backup and uninstall. It appears on the latest attempt only, and only while the app is in a state the action fits. Orbis checks the app again and sends a new request, which goes through the same checks as any other. An update that is tried again saves a backup first. Install and uninstall open their dialog.

Orbis undoes a failed fresh install when it can verify that the app never ran and identify the storage allocated for the install. The values entered for it stay in the memory of Orbis until it restarts, so the install dialog can show them again to the operator who entered them. They are never written to disk. When they are gone, the dialog opens with its defaults.

Backups, updates and the download of an install can be cancelled from their task until Orbis starts to change the app.

## Updates and backups that were cut off

After a power cut or crash, Orbis checks unfinished updates and backups again at least every five minutes. During a server restore these checks wait until the host accepts the restore.

- An interrupted backup ends. Orbis tries to resume each previously active container and reports any that failed to restart. A later Stop takes priority.
- If the new version never started, Orbis can continue a verified update or return to the previous version. It must verify any conversion rollback before starting the previous version.
- A new version that passes verification stays running. Rechecking an uncertain start never replaces the running containers.
- Only an immediate start failure can trigger automatic recovery of the previous version and data. Orbis requires a current pre-update backup and evidence that neither version uses Docker volumes. It saves the data left by the new version first. A running app that reports unhealthy stays up for the operator to decide.

After another power cut Orbis checks the restore receipt before resuming recovery. It removes the failed deployment before starting the exact previous images. If it cannot verify the images, the restored app stays stopped.

When a decision is needed, the app page and task show the available choices. The confirmation applies only to that update and the backup and volume warning shown when it opened.

- **Go back to the version before** saves the present state as a backup and then restores the version and the data from the backup made before the update. Without such a backup only the version goes back and the data stays as it is, or, if the update had already converted the data, the choice is not offered. Data in Docker volumes is not part of backups and always stays as it is.
- **Keep what is there** ends the update and leaves the app and its data as they are.

The task keeps the original failure and log. If the new version starts working, Orbis can finish the update itself. Stop, Restore and Uninstall remain available once the worker has exited. If an update or conversion cannot be verified, Restore can replace it from a known backup. On paired servers make the choice on the member that runs the app.

Resolve pending choices before downgrading Core. If an older Core cannot show a choice, return to a version with update recovery and resolve it there. Deleting the update guard can start the wrong image on restored data.

If an interrupted install may have started, its files stay. Uninstalling that unfinished install preserves the app data directory for reinstallation.

## Limits

Storage failure does not stop application operations. The service continues in memory and the Task centre warns that persistence is unavailable. A corrupt saved file is preserved rather than overwritten. The workspace, top system bar, and Task centre share one browser query, suspended in background tabs. Command completion and Docker application health are distinct readings.

The home workspace's former standalone storage slot is now Recent operations; storage readings live inside System status. The saved widget ID remains `storage` for compatibility with older appearance exports. Existing custom layouts still use the editable grid; the default layout places recent operations beneath the launcher alongside System status.

Core OTA and host package transactions retain their separate durable host-service journals in Update Center. Combining those journals into the Task centre and actor attribution remain outstanding.
