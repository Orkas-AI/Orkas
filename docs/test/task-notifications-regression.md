# Task notifications regression

## Scope

Native notifications are an attention layer for tasks that reach a terminal
state or a delivered user-action gate while Orkas is in the background. On
macOS, an active app with a visible, non-minimized window is in the foreground
even while a native sheet owns focus. Windows and Linux use app window focus.
The app-level
preference and the operating-system permission are independent authorities:
the checkbox stores the user's choice, while the recovery row explains when the
system prevents visible delivery. Notifications do not change task execution,
window-close, or process-exit behavior.
A pending Bash approval stays visible on its task row. Moving Orkas to the
background sends one native reminder. Answering or cancelling the request
clears the pending attention.

The System notifications setting also controls new Activity events. Background
alerts cover blocked tasks, to-do creation and status changes, shared task
mentions and membership changes, and newly published connector cards. The
alert identifies the event without exposing a private title or message.
Selecting it restores the current Orkas window for the same account.
Cloud Sync and shared task bootstrap establish a quiet initial
baseline. Later syncs and connector checks alert once per new version.

New shared-project to-dos assigned to the active account also use this native
attention layer, with distinct To-do copy and grouping. A first complete pull
establishes a device-local baseline. Later complete pulls notify only about
new creations by another member, excluding completed tasks; edits and
reassignments do not generate creation reminders. Repeated pulls and restarts
retain the boundary, including IDs sharing the same creation second. A batch
creates one counted alert and its click targets the newest item in that batch.
The Main process refreshes hidden/minimized/windowless apps at a five-minute
cadence after the preceding check finishes; visible windows retain their
existing refresh behavior. Fully quitting Orkas stops this work.

Clicking a To-do notification validates the current account and shared
membership, refreshes the target task, then opens its project scope on the
To-dos page and scrolls/highlights its row. Deleted/inaccessible targets show
localized feedback; transport failure asks the user to retry. Later explicit
navigation or an account change supersedes an in-flight notification click.

Unread task replies are a separate in-app attention layer. Their red dots are
sidebar-only: next to the Tasks/Projects section labels, the owning project,
and each unread task row. No project header, project tab, or content task list
may mirror those dots.

On macOS, confirm that no Dock badge appears when a task finishes while a
native sheet is open in active Orkas. Then minimize or hide all windows and
confirm that a background completion raises the badge. Restore a visible window
and confirm the badge clears.

## Scenario matrix

| User goal / scenario | Starting state and variation | Expected observable outcome | Consequential failure and recovery | Layer and independent oracle | Current risk or coverage gap |
| --- | --- | --- | --- | --- | --- |
| Keep the notification choice across restarts | Preference missing, enabled, or disabled | Missing defaults to enabled; an explicit choice survives a full relaunch | A stale checkbox misleads the user about delivery; reopening Settings must recover from disk | Config unit plus Electron E2E reads the persisted preference after relaunch | Renderer-only checks cannot prove real IPC and persistence wiring |
| Enable notifications while OS permission is refreshing | Saved preference is off, a focus/load permission read is pending, and the user enables notifications | The new preference remains enabled while a denied OS result still shows the actionable recovery row | Treating the whole read as stale can overwrite the user choice or hide recovery | Renderer race harness independently controls read/write completion and observes the final checkbox and warning | Preference and permission have different authorities and completion order |
| Recover from a failed write | The setter rejects, returns a mismatched value, or throws | The checkbox rolls back to the actual/previous value, is re-enabled, and can be retried | False success leaves notification delivery different from the UI | Renderer harness injects each failure and observes final state and bounded local logs | Optimistic UI must not become the persisted source of truth |
| Recover from blocked system presentation | App preference enabled; permission denied or badge-only; settings route available or unavailable | Warning appears only while blocked, the button appears only when actionable, and focus return refreshes status | The app claims delivery is enabled without a recovery path | Renderer permission-state harness plus platform manual matrix | Real OS presentation state is platform-owned and cannot be fully simulated portably |
| Notice a finished background task | Completed, failed, waiting for input, or cancelled; app focused or backgrounded | Supported background terminal states create one generic native notification; focused/cancelled states do not | Missing notification hides completed work; a false notification distracts the user | Main feature tests observe the native-notification adapter and prohibited calls | Actual banners require platform manual verification |
| Find a Bash approval after leaving the app | The permission dialog opened in the foreground and the account changes, the task is cancelled, the user responds, or Orkas moves to the background | The task row shows awaiting confirmation until resolved. A still-pending request gets one background reminder, and a stale reminder cannot open a resolved request | An unresolved foreground prompt used to disappear from the system notification path on app blur | Main adapter and Bash lifecycle tests assert native show, close and click. Electron dialog regression checks the task row in English and Chinese | Native OS banner presentation remains platform-specific |
| Avoid duplicate action and terminal notifications | A gate is delivered, then its run settles while Orkas remains backgrounded; another run of the same conversation fails | A nearby terminal is coalesced with an OS-confirmed action notification for the same run. Another run, an unbound gate, an expired match, or a rejected action notification leaves terminal delivery available | Duplicate notifications hide the important signal, and coalescing across runs hides a later failure | Main controls intervention, terminal, and OS acknowledgement order; the bus test compares the run identity from both signals | Some non-blocking confirmation tools settle immediately after delivering the action |
| Keep a delivered alert actionable during a grouped update | A newer event arrives while an older alert is present. OS acceptance, rejection, timeout, foreground return and account switch can arrive in different orders | The previous alert keeps its target until the OS accepts its replacement. A rejected or timed-out attempt rolls back its own badge increment; late callbacks cannot reactivate a cleared alert | A lost or stale alert prevents the user from opening the right task | Main delivery cases and Electron navigation with injected native acknowledgements/presentation failure | Native OS banner presentation remains platform-specific |

## Automated coverage

- `test/e2e/task_notifications_e2e_navigation.spec.ts` exercises a real
  background to-do write, captured native notification, and click restoring
  the open task.
- `test/main/features/project_updates.test.ts`,
  `test/main/features/shared_projects/conversations.test.ts` and
  `test/main/features/sync/engine-contexts-reconcile.test.ts` check that new
  committed results can notify and that bootstrap, retries, unchanged state
  and rejected connector results stay quiet.

- `test/main/features/shared-project-task-sync.test.ts` and
  `test/main/features/shared-project-todo-notifications.test.ts`: initial
  baseline, assignment/creator/status filtering, equal-time IDs, restart,
  membership replacement, failed pulls, damaged checkpoint recovery, and a
  10,000-item catch-up with one notification and no task content in its checkpoint.
- `test/main/features/shared-project-background.test.ts`: hidden/windowless
  refresh admission, slow-request serialization, failure cadence and shutdown.
- `test/e2e/shared_projects_e2e_todo_notifications.spec.ts`: production
  refresh/sync/default notification subscription, captured OS options and real
  click handler through Main/Preload/IPC to the visible highlighted row, plus
  deleted-target feedback in Chinese and English. Only the OS presentation and
  remote project API are controlled; actual OS banner presentation remains a
  platform smoke check.

- `test/e2e/settings_e2e_persistence.spec.ts`
  - changes the real Settings checkbox through renderer, preload, Main IPC, and
    persisted configuration;
  - verifies the value after a full Electron relaunch.
- `test/renderer/settings-task-notifications.test.ts`
  - proves the enabling-write versus permission-read race in both completion
    orders;
  - rolls back rejected, mismatched, and thrown writes without disabling retry;
  - shows denied and badge-only recovery only while the app preference is on;
  - refreshes permission after returning from System Settings;
  - verifies all shipped locales provide badge-only recovery copy.
- `test/main/features/config.test.ts`
  - proves default enabled behavior plus explicit disable/re-enable persistence.
- `test/main/features/notification_permissions.test.ts`
  - covers macOS authorization/presentation normalization, Windows setting
    mapping, and platform settings URLs.
- `test/main/features/task_notifications.test.ts`
  - covers focused-window, unsupported-platform, cancelled, and inactive-user
    suppression; generic localized copy; click routing; handle retention; and
    synchronous/asynchronous delivery failure cleanup.
- `test/renderer/task-notification-navigation.test.ts`
  - holds cold-start clicks until initialization, rejects malformed navigation,
    and opens the originating conversation.

## Manual matrix

1. Open Settings → General → System notifications.
   - A new user sees the checkbox enabled.
   - Turning it off suppresses completed, failed, and waiting-for-input system
     notifications without changing task execution or in-app results.
   - Turning it on restores notifications without restarting.
2. Relaunch after each checkbox state.
   - Settings shows the last saved state.
3. Disable Orkas notifications in macOS or Windows settings while the app
   checkbox remains enabled, then return to Settings.
   - A permission warning appears below the checkbox.
   - **Open system settings** is present only when the platform exposes a route.
   - Enabling permission and returning to Orkas hides the stale warning.
   - Turning the app checkbox off hides the warning without changing OS state.
4. On macOS, leave only the app-icon badge enabled and disable banners/alerts
   plus Notification Center.
   - Settings reports that visible presentation is disabled.
   - Restoring banners/alerts or Notification Center clears the warning after
     Orkas regains focus.
5. Start a task and keep the Orkas window focused until completion.
   - No native notification appears.
6. Start a task, then minimize Orkas or focus another application.
   - Exactly one generic notification appears after the entire task finishes.
   - It contains no prompt, conversation title, attachment name, generated
     content, path, or other private user data.
   - On macOS, verify the Dock badge appears when only minimized or hidden
     windows remain, then clears after a visible window returns.
   - Keep an Orkas window visible and open a native sheet. Task completion
     produces no system notification or Dock badge, including after the sheet closes.
7. Click the notification.
   - A minimized or hidden window is restored and focused.
   - The originating conversation opens and its latest history loads.
8. Stop a running task.
   - No native completion notification appears.

## Synchronization protection

The source synchronization rules declare five required shared regions for this
capability: configuration persistence, Main IPC preference handling, Settings
DOM, renderer state handling, and permission-warning styles. Every region is
checked on every synchronization run even when its surrounding multi-feature
file has an accepted whole-file adaptation. Region drift or a missing/ambiguous
anchor must fail closed, repair from the commercial source, and select the
owning focused tests above.

The native outlet previously subscribed only to bus terminal events. A
sensitive permission dialog could therefore block an otherwise live task for
minutes while the user was in another app without producing the promised
action-needed notification. Delivered renderer action surfaces now publish a
content-free intervention signal at the IPC delivery boundary; the existing
notification feature applies the same foreground/account/preference policy as
terminal events. Malformed, cancelled, or undelivered prompts do not signal,
and repeated interactive CLI waiting frames are coalesced per session.
When an action gate and a terminal belong to the same run, the outlet coalesces
them within a short window once the OS confirms the action notification. A new
run in the same conversation remains eligible immediately.
This regression matrix is itself an explicitly inventoried test support file.
That exact declaration overrides the source repository's broad private-docs
filter; unrelated commercial process and design documents remain excluded.

## Residual gap

Automated tests cannot portably force every real macOS/Windows notification
presentation configuration. Release verification must retain manual steps 3–7
and inspect application/runtime logs for delivery rejection, fallback, timeout,
or an unexpected error before reporting the platform path as verified.
