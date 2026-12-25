# Persistent application operations

The Task centre records the Orbis app lifecycle queue's install, start, stop, restart, update, backup, restore, reset, uninstall, and configuration commands. A request is recorded when published, marked running after its app mutex is acquired, and settled from the worker's actual result. A queue delivery error is “Awaiting confirmation,” because a timeout cannot prove that the operation failed. On restart, unresolved records become “Interrupted”; a redelivered command can subsequently settle the same request.

The authenticated `GET /api/tasks` endpoint returns the last 300 records retained for up to 30 days. Records are stored atomically in `/data/state/orbis-tasks/history.json`, with a private directory and mode 0600 file. They contain the request ID, app identity, action, phase, and timestamps.

## Failed tasks

A failed task also keeps its reason, up to 600 characters, and the last lines of the app containers that failed, up to 3000 characters. Passwords, tokens and every private value set for the app are replaced with `[hidden]` before anything is saved. Configuration forms, credentials and backup filenames are never recorded. When the history grows too large, the oldest logs are dropped first. Records without a reason, from an older Orbis, stay readable. Only operators see the reason and the log, in the history and in live messages. Other accounts see the outcome.

**Try again** is offered for install, start, stop, restart, update, backup and uninstall. It appears on the latest attempt only, and only while the app is in a state the action fits. Orbis checks the app again and sends a new request, which goes through the same checks as any other. An update that is tried again saves a backup first. Install and uninstall open their dialog.

A failed install is undone completely. The values entered for it stay in the memory of Orbis until it restarts, so the install dialog can show them again to the operator who entered them. They are never written to disk. When they are gone, the dialog opens with its defaults.

Backups, updates and the download of an install can be cancelled from their task until Orbis starts to change the app.

## Limits

Storage failure does not stop application operations. The service continues in memory and the Task centre warns that persistence is unavailable. A corrupt saved file is preserved rather than overwritten. The workspace, top system bar, and Task centre share one browser query, suspended in background tabs. Command completion and Docker application health are distinct readings.

The home workspace's former standalone storage slot is now Recent operations; storage readings live inside System status. The saved widget ID remains `storage` for compatibility with older appearance exports. Existing custom layouts still use the editable grid; the default layout places recent operations beneath the launcher alongside System status.

Core OTA and host package transactions retain their separate durable host-service journals in Update Center. Combining those journals into the Task centre and actor attribution remain outstanding.
