# Tasks and conversations

## Start with a useful request

A task is the execution conversation for a concrete request: it keeps messages, progress and results, and can continue through follow-up messages. A Project groups related tasks; a to-do records planned work that can be linked to one of these execution conversations.

A strong request names the desired result, its audience, the materials to use, and any constraints on format, tone, deadline, or approval.

The user can attach local files or select available Orkas resources from the task composer. Attachments are best for material needed only in this task; Library or Project resources are better for material that should be reused.

## Add the right capability or context

Use the task's resource selector when a specific agent, skill, connector, or saved source is needed. Selecting fewer relevant resources is usually clearer than selecting everything.

If a required resource is disabled, disconnected, or unavailable to the current account, fix that state first or continue with the capabilities that remain available.

## Follow work in progress

- The current status shows whether Orkas is working, waiting for input, completed, stopped, or failed.
- Progress messages and queued work explain what is happening; they are not the final deliverable.
- User-authored queued messages offer **Send now** when available, **Edit**, and **Cancel**, in that order. **Edit** puts the message back in the main input box with its attachments, references, Skill and Connector chips, and selected Agent. The message stays visible in the queue while editing. New queued messages wait while editing; replies already in progress continue. Use the check button to save back to the same queue position, **Cancel** on its queue row to cancel the message without sending it, or Escape to discard edits and keep the original queued message. Each completed action restores the draft that was previously in the input box. Edits survive switching tasks and reloading the window. If saving fails, the edited text stays in the input box for retry; if the message is no longer editable, copy the text before cancelling the edit and sending a new message.
- Use **Send now** on an eligible message for the active recipient to show it in the conversation immediately, even while that CLI Agent is starting. The message keeps its attachments, references, Skill and Connector selections, and recipient. If the CLI can take the update during the current turn, it will receive it there. Otherwise, the Agent handles it in a follow-up turn. Messages for a different recipient or a nested dispatch keep their place in the queue.
- In the task input, **Shift+Enter** sends the first eligible queued message immediately; its **Send now** button shows **⇧↵**. The unsent composer draft is kept. With no eligible message, or while editing a queued message, Shift+Enter inserts a new line.
- When a Claude Code Agent reports **Background task running**, its current reply remains in progress and continues receiving the CLI's later output. New messages stay queued by default until that reply finishes. **Stop** ends the current CLI turn and its background processes. A continuous background phase is stopped after 24 hours; retry or ask the Agent to continue any unfinished work.
- When no queued message is being edited, a queued message starts automatically when the preceding turn finishes, even if another task is open. Return to the original task to review its progress or stop it.
- If you quit while a chat message is still queued, reopen the same task on this device and look for **Ready to resend**. Choose **Send**, **Edit** to review the text, attachments and references before sending, or **Delete**. The saved message waits for you to send it. It stays on this device.
- In a longer task, use the slim navigation rail at the left of the conversation to preview and jump between turns. Scroll inside the rail to reveal earlier turns.
- When Orkas asks for a choice, confirmation, or form value, answer in the task so work can continue.
- A Codex Agent can show a question panel above the message input while its current reply keeps running. The question panel, task list, and attachments occupy separate rows; scroll this area when space is limited. Choose an option or type an answer for each question, then select **Send answer**. Switching tasks keeps the draft. The submitted answer appears separately in the conversation. Unanswered questions remain available while that CLI turn accepts input. Select **Cancel** to dismiss an unanswered question without sending an answer or stopping the task. Cancelled questions stay closed after switching tasks or reloading. If cancellation fails, the draft is kept so you can retry. The panel also closes after the answer is saved or the turn ends. After the turn ends, send a new message to continue instead. Expiry does not send an answer or interrupt the running Agent.
- Claude Code questions appear as a choice or text dialog. Questions that allow several choices require **Confirm** after selection; a custom answer is also available. Cancelling does not supply an answer. Question deadlines and cancellation follow the CLI. Orkas does not add its own answer timeout. When the CLI clears a request or the run ends, its dialog closes; the CLI decides how to proceed.
- Use **Stop** when the current direction should not continue. Stopping does not automatically undo actions already completed. The stopped message returns to the composer with its attachments, references, Skill and Connector chips, and selected Agent, so it can be corrected and sent again; it also stays in the task as sent. Anything already typed in the composer is kept instead, and a queued message being edited keeps the composer.
- Send an additional message when the outcome needs refinement; keep it in the same task when the context still applies.

## Review and continue

When the task finishes:

1. Check that the result matches the requested outcome.
2. Open generated files or interactive results from the final message.
3. Download or save anything that needs to be used outside Orkas.
4. Ask for a focused revision in the same task when the existing context is useful.
5. Start a new task when the goal or sensitive context is materially different.

**Delete one task.** Open the task’s three-dot menu → **Delete task**, check the task and confirm. This moves the task and its attachments to the Recycle Bin. There is no minimum age for a single task.

Past tasks can be reopened from the conversation or task history. Search by title, phrase, project, or result name. Click a quote from the current task to locate its original message.

To bring messages into another task, choose **Select** on a message, select the messages you want, then choose **Reference in…**. Pick the destination and send from its input box. The quote expands to show the message, its author, time, and included files. Eligible attachments and results can be copied with the quote. Files uploaded by another member stay in the source task under its access permissions. In a shared destination, task members can open the copied files once they sync, even without access to the source task. If a transfer fails, the sender can retry from the message or **Task details** when **Retry** is available.

Clicking a web link in a message opens it in **Task Details > Browser** as a tab of that task; a page already open there is shown again. The task's Agent can read and operate pages opened this way. Shift-, Cmd- or Ctrl-click opens the link in the default browser instead; to always do that, set **Settings > General > Browser > Open links in** to **Default browser**. Links the task browser cannot open still go to the default browser.

To view an HTML file from a task in the Browser, open the file's preview and choose **Open in Orkas browser** (the globe at its top right). The page opens as a tab of that task and its address shows the file. It runs as in the preview: it can load Web content, but of the files on this computer only those in its own folder; other pages in that folder open from its links or by typing their path in the address bar. The task's Agent can read the page like other tabs, but cannot open local files in the Browser itself. **More > Open in default browser** opens the file in the app your computer uses for it. Previews opened outside a task, such as from a project's files, do not offer this.

For an interactive result, open its preview in the task and choose **Open in Orkas browser**. The task browser can load the files bundled with that result, including its styles and scripts, so you can use the page and annotate it in the original task.

To point at a page, use **Annotate** in the **Task Details > Browser** toolbar. Click an element or drag over an area; Esc stops. **Add to chat** takes the whole visible page instead. Either one adds a screenshot to this task's message input, with password, verification-code and card fields blacked out, plus a line naming the page and what was picked; a picked element also gets its CSS selector, so the Agent can find it in the page's source. Write the comment after that line and send as usual. Clicking the page to annotate pauses the task's Agent there, as any input on the page does.

The Browser takes Chrome's shortcuts: Cmd/Ctrl+T new tab, Cmd/Ctrl+W close tab, Cmd/Ctrl+Shift+T reopen the tab just closed, Cmd/Ctrl+L address bar, Cmd/Ctrl+R reload, Cmd+[ / Cmd+] (macOS) or Alt+Left / Alt+Right back and forward, and Cmd/Ctrl+F to find in the page. Right-click a link, image or selected text for actions such as opening a link in a new tab, copying, saving an image to the task's attachments, or searching the selection. Typing in the address bar suggests pages from the browsing history.

**Task Browser data.** **Settings > General > Browser** has **Browsing history** (pages opened in the task Browser, kept on this computer only; search, delete one, or clear all), **Site permissions** (choices you allowed or blocked since Orkas started; reset one site or all), and **Clear browsing data** (history, cookies and site data, cached files). Clearing cookies signs the Browser out of websites, including after a restart; open tabs stay open.

## Organize a task in a Project

For a task outside a Project, use its three-dot menu → **Add to project**. See [Add an existing task to a Project](projects-and-automation.md#add-an-existing-task-to-a-project) for choosing a destination and agents, the running-task restriction, and partial-success handling.

## Share messages and results (commercial edition only)

- Hover over a message to reveal its actions, then use **Share** to create a 30-day link to that message; alternatively, select several messages and share them together.
- If a selected message has generated files, the Share panel lists only files that the public page can preview. Files are not included by default; select only what link visitors should receive. Images, audio, video, PDF, HTML, and text open directly in an isolated preview. Modern Word, Excel, and PowerPoint files are converted on this device to an anonymous read-only HTML preview because browsers cannot open them directly; the original Office file is not included. Each file or generated preview may be up to 10 MB, with a 30 MB total per share.
- Use the result's **More** menu or the Share button in its preview to share one file directly. Files without a supported preview do not show Share.
- A share link includes the chosen content and previews, but not filenames, sizes, download actions, local device paths, or neighboring files. Anyone with the link can view what was selected until the link expires.

If a selected file was moved, deleted, or is no longer accessible, reopen Share after restoring access or choose another result.

## Collaborate on a shared Project task (commercial edition only)

When shared task collaboration is available, open the recipient picker on the shared Project page or type `@` in its composer. Choose one or more people under **Members** and send the first message to create a shared task with them. A member-directed message starts a discussion without starting an Agent.

If a selected member has left the Project by the time you send, the task, message, and attachments stay local. The reason appears under the message. Choose a current member to start sharing, then send a new message if needed.

For an existing task, the owner opens **Add members** or **Task members**, selects Project members, and chooses **Add**. Only task members can see the shared task. Use `@` for a discussion with members or to give an Agent work to run on your desktop. You can do both in one message. Say what each person or Agent should do. If **Arranging** appears, wait for the assignments to appear before sending again.

Open shared attachments and results in the conversation or under **Task details > Files** or **Attachments**. If **Full text not synced** appears, members can still see the preview. The Project owner's cloud storage covers shared tasks. When space runs out, the Project owner can choose **Manage storage** or **Upgrade membership**, when available, beside the affected message or sync status. A task owner can use **End sharing** if that action appears and collaboration on the task is finished. If the task remains shared, ask the Project owner to free up space as needed, then choose **Retry** beside the affected message or file.

In **Task members**, the owner can remove a member or choose **End sharing**. A member can choose **Leave task**. Watch the task header for progress, automatic retry, or local copy saving. Once sharing ends, members stop receiving new messages and files and keep what they downloaded. End or leave sharing before deleting a shared task.

## Retry safely

Hover over a failed or stopped message to reveal **Retry**, then retry after correcting the likely cause or deciding that the interrupted work should continue. Before retrying a task that may have changed an external system, verify what already happened so the same message, record, purchase, or deletion is not performed twice.


## Review connector updates on this computer

In **New Task**, select **Activity**, then **Activity settings**. Turn on **Connector updates**, select the connected sources you want, and save. Sources are off until selected. Configure a model to summarize updates. Sources that spend Orkas credits also need an **Orkas API Key** under **Settings > Models**.

The computer fetches updates daily at 9:00 a.m. local time, with up to 12 hours to catch up. Use **Fetch on this device** for an immediate check. Open the failure details beside **Last fetch** if a source needs attention.

Open a card for its summary and source link when available. **Handle** starts a task in the linked Project if there is one. **Ignore** or **Got it** hides the card; a new update in the same thread can still appear. **Clear records** removes local cards and fetch history and keeps your source choices and confirmed fetch progress.
