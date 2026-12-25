# 项目与工作区模块人工回归 Case

本规范覆盖本机项目、任务、资料库、工作区和恢复。使用隔离的本地用户与临时文件。

## Rich-document source revisions

Rich-document reads and searches share `file_indexer.test.ts` and
`file-tools.test.ts` source-revision coverage: PDF/DOCX/XLSX/PPTX edits that keep
size and mtime, legacy metadata, atomic replacement with colliding timestamps,
replacement during extraction/publication/read, shared concurrent preparation,
and failure recovery. A current cache hit must not reread the original document.
Persistent changes get at most three preparations; a changed in-flight page
must fail rather than claim complete content. Local caches rebuild on demand;
source files and other entries remain untouched. Windows/native package and
unusual filesystem timestamp semantics need separate platform verification.

DOCX source numbering is owned by `docx-numbering.test.ts`: original starts,
instance overrides, nested restart/continuation, inherited styles, Roman/letter
labels, manual text, bullets, tables and escaped labels must agree in Markdown,
HTML and chunks. `office-extract.test.ts` covers concurrent Word/spreadsheet
work, parser failure isolation and main-loop responsiveness. DOCX alone has an
extraction revision: legacy read caches rebuild lazily, without touching sources
or other formats. Existing ready knowledge-base entries still require explicit
re-indexing; no automatic embedding or full-library rebuild is authorized.

Numbering labels become literal text to prevent downstream renderers renumbering
them. This preserves values, not native Word list indentation, accessibility
semantics or page layout. Unsupported active number formats fail explicitly;
Word fields, footnote numbering and unusual namespace/style constructs are not
claimed as a complete Word numbering implementation. XML parsing is bounded
(32 MiB per selected part, 64 MiB combined). Conversion uses the existing two-slot
Office pool and trades extra cold latency/memory for main-thread responsiveness.
Platform measurements and unresolved cache/native findings remain separate evidence; this procedure does not mark those findings accepted.

## Due-day attention

`src/renderer/modules/todo-due.js` shares ownership with the existing project
and personal To-do views. A responsible user's unfinished work becomes visible
on its local calendar due day and remains visible when overdue or viewed.
Completion, deletion, clearing or postponing the day removes that attention;
another member's work must not create the user's attention indicator.

`todo-due.test.ts` covers invalid/future days, midnight and foreground calendar
changes, event coalescing, stale responses, account isolation, failed-read
snapshot preservation and local-only project tabs. `todos_e2e_due_date.spec.ts`
owns the real-window personal/project/home entry-point journey in Chinese and
English. Execution and log acceptance remain specific to each platform/run;
this ownership entry does not mark unrelated project capabilities reviewed.

## 分层评测矩阵

| 核心场景 | 预期用户结果 | 单测 / 集成 | Electron E2E | 模型 benchmark |
| --- | --- | --- | --- | --- |
| 创建、重命名与列表刷新 | 草稿只由用户提交；后台刷新保留文本、焦点和选区，不得擅自创建或改名 | `projects.test.ts`、`projects-delete-navigation.test.ts` | 真实刷新覆盖 create/rename 草稿、重复名修正和重启持久化 | 不适用 |
| 项目运行状态 | 项目标题实时显示本项目“x 在执行”，多项目并行不串数，停止后立即消失 | `conversation-sidebar.test.ts`、`projects-delete-navigation.test.ts` | 多项目并行任务的侧栏可见状态 | 不适用 |
| 项目文件与工作区 | 所有读写、预览、移动和 reveal 都留在当前工作区，失败不留下半份目录 | `project_files.test.ts`、workspace、Library 集成与路径负例 | 上传、预览、删除和重启 | 不适用 |
| 项目 To-do、说明、记忆与绑定 | 状态持久化且按项目隔离；并发 UI/模型修改不会静默覆盖 | project task/state tool、memory、Renderer race tests | 状态、Agent 绑定及模型工具真实链路 | Commander 项目路由/优先级场景 |
| 项目删除与恢复 | 对话、任务、索引和文件一起进入回收站；失败或迟到结果不得产生半删除/复活 | projects、recycle、indexer 集成 fault cases | 取消、删除、恢复、重新索引 | 不适用 |
| 跨会话项目续做 | 模型读取本项目证据和历史，不凭参数记忆编造，也不串到其他项目 | prompt/tool contracts | 本地模型 SSE 真实对话、重启且不重放模型 | Commander Library/项目连续性 benchmark |

## 自动化覆盖

`test/e2e/projects_e2e_smoke.spec.ts` owns the real-window project journey:
create, duplicate-name correction, rename, cancelled deletion, recycle recovery,
instructions, memory, task state, Library upload/preview/delete, vector removal
and re-indexing, Agent binding, conversation ownership, actual assembled project
context, evidence-based cross-session continuation, and restart without replay.
Run-specific execution and unresolved findings are recorded separately; listing
these scenarios is not a current pass. Main-process cases own concurrent unique
names, invalid UTF-8 directory rollback, symlink rejection and late indexing after
delete. Private benchmark and cloud collaboration fixtures are excluded.

Commander project setup creates independently by default. Explicitly opting in to filing preserves the current task and binds it at turn end. The tool and sidebar owners verify both paths.

## Refresh and failure recovery portfolio

1. Type an unfinished project name, then force a list refresh that replaces the
   focused DOM. Text, selection and focus survive; no blur-triggered creation
   occurs. Cancel, reread durable state and verify no hidden project exists.
2. Repeat for rename. Create and rename retain their draft, original value,
   error, commit lock and request generation; redraw alone cannot submit either.
3. Hold a create response while trying to edit the in-flight editor or rename a
   different project. The active editor retains ownership; one accepted response
   cannot be discarded as stale after the project was actually saved.
4. Correct a duplicate name and retry successfully. Use real Electron for browser
   blur semantics and deterministic delayed IPC cases for response ordering.
5. Reject a project-list refresh: preserve the last successful sidebar snapshot.
   Complete two overlapping refreshes in reverse order: the newer request wins.
6. Reject child enumeration before cascading deletion: mutate nothing. Fail the
   second child deletion after the first succeeds: restore and verify the exact
   project/conversation/automation snapshot. A failed root removal also retains
   the chosen machine-local workspace. Never report a half deletion as success.


## 项目 UI

1. 新建、重命名、删除项目后，项目列表、项目详情、侧边栏和相关任务应一致刷新。
2. 项目内有任务执行时，侧栏对应项目标题应显示本项目的“x 在执行”；同一项目并行任务应合计，不同项目不应串数，最后一个任务完成或中止后文案应立即消失。
3. 项目详情中任务、自动化、资料库、文件 tab 切换应保持状态准确，不应串到其他项目。
4. 长项目名、多语言描述和长 chip 在宽屏/窄屏下不应溢出或遮挡。
5. 项目侧边栏及自动化等项目选择器应按项目显示名称的字母序排列；数字按自然顺序排列，例如 `Project 2` 在 `Project 10` 前。
6. 添加智能体/技能弹窗在搜索前、筛选到单条结果和无结果时应保持同一高度，列表只在弹窗内部滚动；搜索框应使用透明底色，聚焦时只改变边框。
7. 同一用户并发提交仅大小写不同的项目创建或改名请求时，只能有一个成功；列表和重启后的落盘数据中不得出现两个同名项目。

## Project to-dos and review

1. Create and edit a task from the project board. Saving persists its complete content, owner, and status; cancelling an edit leaves the stored task unchanged. A refresh must preserve an unsaved draft and must not overwrite a concurrent model status update.
2. The board and status selector expose exactly `todo`, `progress`, `review`, and `done`. Status selection moves the card to the corresponding column and updates counts. Clicking card content or padding expands the full text; clicking again collapses it. Enter/Space on the content performs the same toggle. Refresh retains the reading state without writing task data; editing is available through the overflow menu. Agent, status and attachment controls keep their own actions.
3. The overflow menu offers immediate processing for `todo`, `progress`, and `review`. For `todo` and `progress`, verified delivery advances to `review`. Explicit processing of `review` advances to `done` only after successful verification. Failed or incomplete processing must not claim completion. A `done` task has no immediate-processing entry.
4. Native Agents and CLI Agents can create, edit, and complete tasks within the bound project. Their tool schema exposes only content for task text and exactly the four statuses. Verify multiline content beyond 200 characters survives creation, editing, execution, and restart; reject content beyond 4,000 characters without mutation. Writes using `blocked`, `cancelled`, `in_progress`, or `in_review` fail without changing the task; another project's target is rejected.
5. Seed legacy task files in an isolated project and account-global scope: `in_progress` reads as `progress`, `in_review` as `review`, and `blocked`/`cancelled` as `todo`. Reading leaves source bytes unchanged; an ordinary edit persists the canonical status. Preserve content, owner, dependencies, attachments, and original conversation association. Ignore a legacy result_ref without rewriting the file on read; ordinary saves omit it. Legacy title/detail fields combine into content on read without rewriting the file; subsequent saves store only content. A canonical content field takes precedence over stale legacy fields. Reopened tasks count as open and have no completion timestamp; restart retains the edited result.
6. A task referencing a formerly cancelled dependency must wait for that dependency to finish. Completing the reopened dependency makes the dependent task actionable.
7. Completing a task requires only its task ID and must not create a Library copy. Native and CLI schemas omit `result_ref`; old caller extras are ignored and reported. Reopening retains attachments and the execution conversation. When the user explicitly requests a Library save, verify the saved file is readable there and an out-of-scope source is rejected. Anonymous workers return their result to their dispatcher for the backlog update.
8. Board cards show the creation day after the Agent assignment. **Forward to task** opens the picker without a current-task mark and adds one card to the chosen task's draft without sending it. Forwarding the same to-do again keeps one card. At send time the host re-reads the local to-do, drops missing or inaccessible tasks, and saves the verified snapshot on the user message. The model receives the quoted `<referenced-todos>` data before the request. After restart the card renders from history and its title opens the live to-do. Quoting the sent message carries the card's text without creating a second live reference. The host checks are covered by `chat_todo_cards.test.ts` and `reference-flattening.test.ts`. `todos_e2e_forward.spec.ts` verifies the journey in Chinese and English at 1280×800 and 900×700.

## Project automatic advancement (off by default)

1. The project board's automatic-advancement control uses the shared compact button style and persists its enabled state when the project is reopened.
2. When enabled, select one `todo` whose dependencies are `done` (or whose stale dependency references no longer exist). Start its conversation, mark it `progress`, and let the executor verify delivery before advancing it to `review`.
3. With only `progress`, `review`, and `done` tasks, or unfinished dependencies, no task is actionable. An old `cancelled` task reopens as `todo` and follows normal selection and cooldown rules.
4. Once a selected task leaves `todo`, later independent tasks may advance after the cooldown even while its conversation continues. Overlapping attempts to admit the same task must not create duplicate conversations. The daily limit remains enforced.
5. Disabling advancement prevents new automatic starts. Configuration, counts and leases remain device-local; another device cannot acquire this local execution.

## 工作区与文件

1. 选择真实目录作为工作区后，文件 tab、reveal、预览、读写文件应指向同一目录。
2. 读写文件时，工作区外路径、符号链接越权和路径穿越应被拒绝并显示可理解提示。
3. 模型生成文件后，消息附件 chip、文件 tab、工作区目录和系统 reveal 应一致。
4. 删除或移动真实文件后，UI 应刷新或提示文件不存在，不应打开旧缓存。
5. 向项目 Library 复制含合法文件和损坏 UTF-8 文本的嵌套目录时，应拒绝整个目录且不留下半份目标；已落盘的符号链接不得被预览、读取或编辑到项目目录外。
6. Project Library text uploads/imports accept files up to 200 MiB, matching chat attachments. Text over 5 MiB remains saved but cannot use whole-text preview/edit or automatic search indexing; the indexing message must explain that the assistant can read selected sections. Verify the source bytes remain intact, a file exceeding 200 MiB is rejected, a formerly indexed file growing beyond 5 MiB no longer returns stale search chunks, and replacing it with text of at most 5 MiB restores indexing.

## 项目联动

1. 从项目内新建对话、自动化、资料库文件，应带项目归属，并只显示在对应项目列表。
2. 项目删除进入回收站后，关联任务、自动化、资料库文件应从 UI 移除；恢复后回到原项目。
3. 完成一次 v4 项目目录迁移后连续重启，后续正常启动不应重复扫描/搬运旧目录；恢复旧版本地数据后，强制修复仍应将旧路径迁入项目目录。

## 项目说明与项目记忆

1. 打开项目详情，右侧“上下文”卡片：标题显示“上下文”，说明和记忆分别位于卡片内的 tab；说明输入框可编辑并保存，保存后该项目每个对话的系统提示都应带上这段说明。
2. 指挥官（项目主对话）中让其"把这条写进项目说明/更新项目目标"，应通过 `project_instructions` 工具写入 `ORKAS.md`，UI 项目说明同步刷新；让其"记住这个项目决策"，应写入项目记忆（`cross_session_memory` target `project`）。
3. 被指挥官派发的子 agent 对话中，子 agent 尝试写项目说明或项目记忆应被拒绝（只读），但能读取/list；子 agent 应把项目级事实交回结果，由指挥官记录。
4. 非项目对话中不应出现 `project` 记忆层，也不应有 `project_instructions`、`project_tasks` 工具。

## 日志与安全

1. 日志应能定位项目 id 掩码、工作区 path hash、操作类型和错误摘要。
2. 日志不能输出完整本地路径、完整文件名、文件内容、模型 key、邮箱或手机号。

## 邀请成员入口

项目菜单保留“邀请成员”。点击只打开商业版说明，取消保持项目、工作区、草稿和焦点；只有明确点击下载才打开带当前有效语言的官方下载页。不得联系成员服务、发邀请或改写项目身份。所有界面语言以及窄窗口均应保持可操作。待办卡片和编辑器不显示真人责任人；可选 Agent 指派和“未指定”继续可用。

## Shared instruction limit ownership

The Projects owner includes `bin/project-instructions-contract.cjs`. Native
project tools, the MCP bridge and both host writers share its 4,000 UTF-16
code-unit limit. The host rejects oversized content without clipping or
changing saved instructions; conditional replacement also preserves concurrent
edits. `projects.test.ts` covers ASCII, CJK and supplementary Unicode at and
above the boundary, unchanged state on rejection and corrected replacement.
`project-state-tools-integration.test.ts` and local-agent `bridge.test.ts`
cover scoped execution and conflict recovery. Inventory ownership does not
change tool descriptions, limits, permissions or prompt assembly.

The matching `.d.cts` file belongs to this contract but is build-only. Source
packaging preflight must accept it, while the packaged entrypoint gate rejects
a missing package exclusion. The executable `.cjs` helper remains shipped.

## Local saves and derived background work

Ordinary edits complete at durable local storage, including local validation,
locks, attachment metadata and revision checks. Library extraction/vectorization
does not extend that completion boundary or convert a committed mutation into a
failed save. Explicit install and download operations retain their own remote
completion and error contracts.

- Hold the fixture embedder while saving global Library text, importing a path
  and uploading a project source. Read exact stored bytes before embedding
  completes; release and verify eventual ready state. Close the derived corpus
  before saving, then resume/reconcile and verify indexing recovers without
  resaving or duplicating the source. A throwing pending-status consumer cannot
  strand an admitted job. Use controlled inference, never an actual model call.
- Move between Libraries with failed post-removal index admission. A completed
  local move succeeds and retains the destination; source/destination revision
  and rollback guards still protect genuine copy/delete failures.
- Confirm project instructions, names, Agent bindings, task attachments and
  metadata are durable locally. Conditional revision conflicts still reject
  without changing the source. No shared-project publication is implemented in
  this build.

Owners: `projects.test.ts`, `project_files.test.ts`, `project_tasks.test.ts`,
`library-corpus-lifecycle.test.ts`, and `library_transfer_integration.test.ts`.
These local fixture results do not establish Windows or Linux native acceptance.
