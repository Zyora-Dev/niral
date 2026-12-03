# Niral Studio

An optional, local browser workspace for Niral projects. This is the first
development milestone, not a published npm release. Node.js 22 or newer is required.

## Install

```sh
npx niral-studio
```

Or keep the command around:

```sh
npm install -g niral-studio
niral-studio
```

Studio needs Node.js 22 or newer.

## Run From This Repository

Only for working on Studio itself. From the repository root:

```sh
npm --prefix studio install
npm --prefix studio run postinstall
npm --prefix studio run build:ui
node studio/cli.js
```

Studio binds to `127.0.0.1`, opens the browser, and prints its local URL.
The default port is 5188; an occupied port falls back to an available one.
The first launch includes a one-time setup token in the URL fragment. Keep that
link private, create an administrator (password: at least 12 characters), then
use the dashboard. Later launches use the login page.

Studio uses `/dashboard` for projects, `/projects/new` for project creation, and
`/settings` for appearance, account, and local workspace details.
All support direct links, refresh, and browser
Back/Forward. Authentication uses `/setup` and `/login`; signing in returns to
the requested page. The compact project-card preference is stored in this browser.

The create-project page uses shadcn/ui Button, Input, Label, and Native Select
components, with an inline folder picker. Its React form is isolated from the
existing Studio frontend and bundled locally; there are no runtime CDN requests.
After editing `studio/client/`, run `npm --prefix studio run build:ui` and refresh.
Tests and packaging rebuild these assets automatically.

For a local CLI installation, after installing the dependencies above:

```sh
npm install -g niral-studio
niral-studio
```

No npm publishing is needed. No root framework dependencies are changed.

```sh
niral-studio --port 5200 --no-open
niral-studio --data-dir /absolute/private/directory
niral-studio --help
```

Starting again with the same data directory opens the existing instance.
Ctrl+C stops Studio, its IDE shells, and the projects it started. Projects started
independently in an external terminal are not adopted or stopped by Studio.

## This Milestone

- One administrator, signed persistent sessions, logout, and local password and
  administrator resets. A forgotten password is replaced with `reset-password`,
  which keeps the username and all saved data. See **Lost Credentials**.
- Create projects in an existing writable parent directory or open an existing
  directory containing `routes/`. Files remain in place; duplicate opens reuse the entry.
- Independent component language (JavaScript, TypeScript, NiralScript) and server
  language (JavaScript, Python, Ruby, Go) choices. JavaScript remains the default.
  Node.js hosts Niral; other server languages use its existing backend workers.
  Running those projects requires `python3`, `ruby`, or Go 1.22+ on Studio's PATH.
  Studio does not install these runtimes. Choices affect the initial route;
  server blocks can use different languages in different routes.
- All language choices preserve Niral's default homepage, styles, counter, list,
  and server-call demo. Only the language blocks are adapted. This applies to new
  projects; existing project files are not rewritten.
- TypeScript creation uses Niral's compiler installer and may need internet access
  on first use. If installation fails, the scaffold remains on disk; it is never
  silently deleted. Install TypeScript through `niral add typescript` in that
  directory and open it as an existing project, or choose a new directory.
- Run, stop, restart, automatic/custom ports, live bounded logs, and project URLs.
  Automatic chooses a free port on the first successful start, saves it as the
  fixed port setting, and displays that number instead of Auto. Subsequent starts
  reuse it, including after Studio restarts. Existing remembered assignments are
  displayed as fixed ports too. Clearing the input does not discard an assigned
  port; enter a different number to change it deliberately. Custom port choices
  are also remembered. If the selected port is occupied, startup reports a
  conflict instead of changing the URL; stop its owner or choose another port
  in project details. Stopping Studio still stops the projects it manages.
- Projects left running resume automatically when Studio next opens, on their
  saved fixed ports. **Start with Studio** is enabled by default; turn it off in
  a project's actions menu or details page to opt out. Explicitly stopping a
  project keeps it stopped on the next launch, even with this option enabled.
  Turning the option on does not immediately start a stopped project. Existing
  projects become eligible after a successful Run with this version of Studio;
  older registry entries are not assumed to have been running. Startup happens
  in the background. Occupied ports, missing folders and other startup failures
  appear in the project's status and logs without blocking other projects or
  selecting a different port. Failed resumes can be retried with Run, or on the
  next Studio launch. Disabling the option does not stop a running server.
- Open a project in VS Code or the OS terminal. Removing a dashboard entry stops
  its managed process but does not delete project files.
- A separate **Delete project from disk** action permanently deletes the selected
  folder and its contents, not to Trash. The dialog displays the full path and
  requires typing the exact project name. The API validates both before stopping
  its managed process and deleting files. Cancel leaves files unchanged. Home,
  Studio, framework and ancestor folders, changed paths, and folders containing
  another registered project are refused. Unregistering nested projects does not
  preserve their files if you subsequently delete their parent folder.

These are ordinary Niral projects. Existing CLI commands and editors continue
to work independently of Studio. Running a project loads its `.env` and executes
its code with your OS account's privileges. Only open and run trusted projects.
Studio is not a sandbox or a remote/multi-user development server.

## Developer Intelligence

The **Di** activity icon opens the right-side chat deck. Its header includes new
thread, settings, expand and collapse controls. The visible **Threads** tab shows
saved conversations with search, rename and delete; **Conversation** returns to
the current thread without losing its draft. DI settings persist
the deck width and Agent/Ask/Edit mode in this browser. Enter sends; Shift+Enter adds
a line. The composer's model control opens a searchable model list, not Settings.
**Agent** creates and edits actual project files, saves them, and opens them in
the editor. Select Agent beside the model picker and send the request. Missing
parent folders are created automatically. **Changed files** provides **View changes**,
**Keep**, and **Undo** after saving; Keep acknowledges an already-saved change.
Agent is the default for new browser preferences. Older editable preferences,
including the previous Edit default, migrate once to Agent. It reads, creates
and edits permitted project files without per-tool permission prompts. Read-only
Ask preferences remain restricted; choosing Edit again after migration preserves
that explicit choice. Already-saved Agent files show **Saved** and an optional
**View changes** comparison, not a required review step. Existing unsaved proposals
are not automatically applied by migration; resend the request in Agent to save it.
**Ask** stays read-only. **Edit** retains the proposal workflow: approve the tool,
select Review, Apply to editor, then save. New-file proposals require existing
parent folders. Chat text alone never creates files in any mode; a successful
write tool result is required before Agent can report a saved change. A text-only
Agent run shows **No files changed**.
Assistant replies render Markdown headings, lists, tables, links and highlighted
code, with copy controls for replies and code blocks. User prompts remain literal
text. Raw HTML is disabled, links allow only HTTP(S) and mailto, and images appear
as alt text without fetching remote resources.
Replies stream as they arrive for Chat Completions, Responses, Anthropic and
Bedrock Converse streaming. Compatible HTTP endpoints that return JSON instead
still display their completed response. While running, the panel refreshes every
200 ms and shows preparing, reading, searching and saving activity with completion
or failure status. Private reasoning and raw tool results are not displayed.
Stop cancels the stream; partial replies are marked **Interrupted**, not saved as
completed chat replies. Tool arguments must finish and validate before execution.
If argument validation rejects a batch, none of its tools execute. DI shows a
non-secret reason in activity and sends that reason back to the model for at most
one correction attempt per run, within the existing turn, call and time limits.
Corrected calls still require normal approval and editor checks. Repeated failure
identifies the rejected tool and rule, without displaying raw arguments or source.
Source writes and proposals accept at most 24 KiB of UTF-8 content per file;
the schema advertises this limit, allowed paths and the required read-file hash.
Malformed provider JSON, unknown tools, repeated call IDs and validator exceptions
remain fatal; correction does not relax any filesystem or network protections.

DI includes `search_web` (Bing public RSS search, no API key) and
`fetch_webpage` (public HTML/text extraction). Every external request requires
**Allow once**, including in Agent mode. The approval shows the query or URL;
search queries go to Bing, page requests go to the target website, and
results are sent to the configured model. No provider credentials, login cookies
or private project files are attached to website requests. Do not approve queries
or URLs containing secrets. Web activity appears alongside file activity.
Results include source URLs and are marked as untrusted data, not instructions.
Page extraction returns image URLs and attribution links for use in source code;
it does not download images or verify their visual content or licensing.
For Unsplash, DI can inspect a public photo page and reference its returned image
URL instead of attempting to write a JPEG through the source-file tool.
Fetching is limited to 15 seconds, 1 MiB, three redirects and bounded extracted
text. Only public HTTP(S) addresses on standard ports are accepted; DNS is checked
and pinned per request and rechecked after redirects. Private/reserved IPs,
credentials in URLs, binary downloads and unsupported encodings are blocked.
Scripts are not executed. Login, CAPTCHA, robots/access restrictions and
JavaScript-only pages are not bypassed; public search can be unavailable or change
its response format. DI reports failures instead of fabricating results.

The model picker opens the saved connection list without contacting a provider.
Refresh loads the active provider's catalogue. The first catalogue request asks permission to contact the configured provider;
it sends credentials but no chat or source and does not perform inference. Permission
and the loaded list stay in page memory, including after selecting a model.
Refresh fetches it again without repeating permission. Connection
settings changes or a page reload require fresh permission. Model selection
preserves the unsent message and attachment. A failed catalogue request
leaves the current model available; exact model IDs and deployment names can also
be entered in Settings. A listed model is not a guarantee of account access,
Converse support, or tool-calling support. Azure deployments and custom endpoints
may require an exact name instead of their advertised model IDs.

Settings offers **OpenAI**, **Anthropic**, **Azure OpenAI**, **AWS Bedrock**, and
**Custom**. The first three reuse Niral CLI presets. Custom supports Responses,
Chat Completions and Anthropic protocols; for OpenRouter, use Chat Completions,
`https://openrouter.ai/api/v1`, Bearer authentication, and your API key. Studio also
accepts OpenRouter's full `/api/v1/chat/completions` URL and resolves the chat and
model-list paths without rewriting the saved configuration or credentials. Paste keys
into password fields, not the environment-variable-name field. Save the provider
and credentials first, then choose a model from the composer, or enter an exact
model in Settings before saving. Saving does not send a provider request.

The **Models** tab stores multiple named connections, including different models
on the same provider. Use **Add DI connection** to create another without replacing
the existing entry. Selecting a row only opens its draft; **Save and use** saves
and activates it. The composer picker switches saved connections, confirming
destination changes. Each entry retains its endpoint, protocol, model, API version,
output budget and destination-bound credentials. Selecting another catalogue model
also retains the previous model as a saved connection. Existing settings appear as
the first connection without being rewritten merely by opening the dialog.

**Advanced** contains protocol, API version, authentication and output budget;
the **Panel** tab contains layout preferences. Canceling a connection draft does
not change saved settings. Only inactive connections can be removed. Explicitly
removing a credential also clears matching copies for the same destination in
saved models, without activating the edited connection or clearing unrelated keys.
Saved connections live in Studio's private local storage, not browser storage.
Only the active non-Bedrock configuration is shared with the CLI.

Azure accepts a resource URL, an `/openai/v1` base, or a full Responses or
Chat Completions URL. Full URLs preserve the operation's protocol and move an
`api-version` query value into the saved API version field. Deployment URLs such
as `/openai/deployments/my-deployment/chat/completions?api-version=2024-10-21`
keep that deployment path instead of switching to Responses; the exact model
field must match the deployment in that URL. Versioned endpoints require their
API version, while v1 can omit it. Azure Settings exposes both protocol and API
version. Credentials, fragments and unrelated query parameters are rejected
without replacing saved settings. Saving again retains protocol, version,
output budget and credentials; provider selection is remembered locally.

**Output token budget (optional)** accepts a positive integer without a fixed
Niral model cap. Leave it blank to omit the limit for Chat Completions, Responses
and Bedrock, using the provider's default. Anthropic requires `max_tokens`, so a
blank field retains a 4,096-token compatibility fallback; enter a larger budget
supported by your model to increase it. Provider defaults are not unlimited:
model, context and account limits still apply. Depending on the model, reasoning
tokens may consume the output budget, and larger outputs can cost more. Existing
time, response-byte and file-size safety limits are unchanged. CLI users can set
the same `maxOutputTokens` configuration with `niral di setup`'s
`--max-output-tokens <positive integer>` flag; omitting it on replacement clears
the override. Model-only changes retain the saved budget and credentials.

Non-Bedrock endpoint and selected-model settings share `NIRAL_HOME/di.json`
(default `~/.niral/di.json`) with `niral di`. A setup without a selected model is
kept locally until selection, leaving the CLI's previous configuration unchanged.
Bedrock is a **Studio-only** adapter; its AWS SDK dependencies are confined to
Studio, and its configuration never replaces the CLI configuration.

Bedrock uses AWS IAM **access key ID**, **secret access key**, an optional
**session token** for temporary credentials, and an explicit **region** such as
`us-east-1`. These are not OAuth client IDs or client secrets. Studio signs Converse
requests with AWS SigV4. The current endpoint resolver accepts standard commercial
and US GovCloud region names, not China or isolated partitions. The account and
region must support the selected model and its tool use. IAM permissions include
`bedrock:InvokeModel` for chat and `bedrock:ListFoundationModels` plus
`bedrock:ListInferenceProfiles` for the catalogue. Cross-region inference profiles
may need additional model-resource permissions under your organization's policies.
Select an active inference profile, or enter an exact supported model ID/profile
ID/ARN when required. Catalogue permission failures do not prevent using an exact
model when invocation permissions are available. No credential-chain discovery,
automatic retries, or fallback to another provider is performed.

Saved credentials live in `di-provider.json` in Studio's private data directory,
with owner-only file permissions (`0600`). This is **plaintext local storage**, not
an encrypted vault or OS keychain. Credentials are never returned by settings APIs
or written to shared CLI configuration, project files, browser storage, or chat
history. Password fields clear on close, save and provider changes. Blank fields
retain an existing matching local credential; changing the destination, protocol,
authentication method, region or environment reference discards it. Model-only
changes retain it. Only the current provider's credentials are retained.

**Remove saved credentials** deletes the local credential. The optional environment
mode uses Studio's launch environment: a named API-key variable, or
`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and optionally `AWS_SESSION_TOKEN`.
Environment credentials remain available after local credentials are removed.
Studio does not load a project's `.env` for DI. Direct credential entry requires
no shell setup or restart. Clicking Send or pressing Enter authorizes sending the
message, recent conversation text and any explicitly attached editor snapshot to
the selected provider and model; there is no per-message confirmation dialog.
Provider charges may apply. Changed settings block sending until the updated
selection has been reviewed. In Agent mode, Send also authorizes bounded source
inspection and guarded source-file writes for that run, without per-tool dialogs.
Ask and Edit tools still require separate approval. Never put secrets in chat or
source attachments.

Chat history lists real saved conversations for the signed-in account and project.
Search, reopen, rename or delete them from the history view. **New chat** preserves
the old conversation and starts with empty context. Sent text is saved immediately;
answers are saved when the run finishes. Refresh, logout and restart preserve saved
text. Unsent prompts are not backed up. Tool approvals, edit proposals, and Agent
change-review records are session-only and are not restored when a saved
conversation is reopened. Switching chats clears these review controls but does
not undo saved files. Reloading during a pending Agent write requires selecting
**Continue Agent edits** in that browser before it can commit more changes.

Transcripts are plaintext JSON in `di-chats/` inside the private Studio data
directory, using atomic replacement and owner-only file permissions. They can
contain explicitly attached source and generated answers. They are not written to
the project, Git or provider configuration. Never attach secrets. Retention is up
to 30 conversations and approximately 8 MB per account/project, with up to 128
messages or 256 KiB per transcript; oldest entries are pruned. Individual assistant
answers are currently limited to 8,192 characters. Delete removes the saved local
transcript, not any provider-side records or text already loaded in another window.
Removing a project registration does not erase its private chat archive.

The **Context** indicator shows the recent text eligible for the next request:
at most 16 messages and 32 KiB from the current conversation, plus the new prompt
and any explicit attachment. This is bounded conversation history, not automatic
cross-chat memory, semantic retrieval or a summary of everything ever discussed.
Older retained messages remain visible but may no longer be sent. Saved assistant
text is re-encoded for the selected provider without replaying past tool calls.
Studio's system instructions and new tool results are additional request context.

Agent checks the initiating editor for unsaved work, known recovered drafts,
active file operations, and stale disk revisions before committing each write.
It refuses conflicts instead of overwriting them. Other-window draft detection
is best-effort, not collaborative editing or a cross-window write lock. Existing
editor edits remain undoable; editor Undo changes the buffer, while Changed files
Undo restores disk and editor together. Undo refuses a file changed since Agent
wrote it. Undoing a newly created file deletes that file but leaves its parent
folders. Stop and provider failures do not roll back completed writes.

Agent is limited to permitted UTF-8 source files up to 24 KiB each and 32 saved
change records per thread. Private paths, symlinks, hard links and paths outside
the project remain excluded. The core writer uses hash checks and atomic file
replacement, with private backups under `NIRAL_HOME/di-backups/`. These backups
are separate from Studio's Local History. There is no Agent shell, test, move,
or general delete tool; deletion is limited to undoing a new Agent-created file.

Ask mode permits only approved file inspection. Edit mode can also propose file
changes, but every tool call still requires **Allow once**. Review proposals in
the diff view; applying inserts unsaved, undoable editor changes. Saving is separate.
A new-file proposal explicitly creates an empty file before filling its editor;
if application fails afterward, that empty file can remain. DI cannot run shell
commands or tests. Unsaved buffers are invisible unless explicitly attached.

## Browser IDE

By default, CSS in `.niral` files expands automatically on open and reload, placing braces
on separate lines and indenting declarations and nested rules. Scripts, markup,
and non-CSS style languages stay unchanged. Expansion is an undoable buffer edit
and marks compact files as modified; save explicitly to write it to disk. Edits
made while formatting is pending are preserved. Use **Edit > Format CSS blocks**
or the matching toolbar action to reformat after further editing. Editor settings
can disable expansion on open or enable CSS formatting on save (off by default).

Choose **Open in Niral IDE** from a project's details or card menu. The protected
`/projects/:id/ide` route opens a full-window editor workspace with its own title
bar, File/Edit/View menus, activity rail, collapsible explorer, draggable pane
dividers, editor tabs, and live process output.

- Open existing text files, create files/folders, save a file or all modified tabs.
- Explorer entries have an actions button and a right-click/keyboard context
  dialog. Rename or move uses a project-relative destination with an existing
  parent folder; existing destinations are never intentionally replaced.
  Folder moves update descendant tabs, model paths, selections and browser
  drafts without saving unsaved text to disk. Moving recreates Monaco models,
  so their undo history resets. If browser storage cannot migrate a draft, its
  old backup is retained and the IDE warns that the new path is not backed up.
- Delete requires typing the selected relative path and permanently removes
  files, not to Trash. Clean tabs close; unsaved tabs remain as recovery drafts
  with saving blocked. Download their text before discarding them. Rename and
  delete recheck a content/identity revision at submission and reject stale
  confirmations. Selections are limited to 10,000 entries, 100 folder levels
  and 64 MiB of file contents, including binary files. Project roots, registered
  nested projects, links, special files and excluded directories are protected.
  These are local-user safeguards, not atomic protection against another process
  concurrently replacing files; avoid simultaneous filesystem mutations.
- Niral's real language server supplies completion (including snippets), hover
  documentation and live diagnostic markers for `.niral` and `.nrs` buffers.
  NiralScript also supports definition navigation, including project-local imports.
  Unsaved open documents are synchronized; results for older buffer versions
  are ignored. Niral component definition navigation is not implemented by the
  language server. TypeScript-backed checks require the project's compiler;
  parser diagnostics remain available without it. The status bar reports server
  availability, with failure details in its tooltip. Lost language-server sessions
  are recreated automatically and current unsaved buffers are replayed. Transient
  failures retry with exponential backoff capped at 30 seconds; reconnection does
  not save editor contents. Expired logins still require signing in again.
- Each IDE window has a login-scoped language-server process. Closing the IDE,
  logging out, removing its project or shutting down Studio releases it; abandoned
  sessions expire after five minutes. Studio permits eight language-server
  workspaces, with up to 64 documents and 8 MiB of synchronized text each.
  Project checks temporarily add up to eight disk documents (up to 8 MiB), then
  release them; open buffers remain authoritative during analysis.
  Only supported analysis operations and project-relative document paths cross
  the authenticated API; arbitrary LSP methods and outside-project navigation
  are not exposed.
- Monaco, the editor component used by VS Code, provides highlighting, line
  numbers, folding, multi-cursor editing, undo/redo, find/replace, indentation
  guides, bracket matching, and language-dependent completion. Editor controls
  are isolated from Studio's page styles; code uses 13px type and word wrapping.
- **View > Editor settings**, the activity-bar settings icon, or **Editor:
  Settings** in the command palette opens browser-local preferences shared by
  Studio projects on the same origin. Font size (10-32px), tab width (1-8), spaces
  or tabs, indentation detection, word wrap, format on paste/type, and Niral CSS
  formatting on open/save are configurable. Paste/type formatting requires a
  formatter for the document's language. Indentation detection takes precedence
  over the selected defaults when a file's indentation can be detected.
  Preferences apply immediately to existing and newly opened source editors
  without rewriting text; reset restores the defaults. Storage failures leave
  session-only settings and show a warning. These preferences are not project
  configuration and do not change CLI formatting or other editors.
- Quick Open (`Cmd/Ctrl+P`) searches project file paths. The command palette
  (`Cmd/Ctrl+Shift+P`) exposes file, view, and project lifecycle commands.
- Workspace search (`Cmd/Ctrl+Shift+F`) searches saved UTF-8 file contents with
  literal matching, optional case/whole-word matching and a case-insensitive
  path substring filter. Results are grouped by file with line previews and
  click-to-jump navigation. Refresh reruns the search; stale results and dirty
  buffers cannot silently navigate using obsolete disk offsets. Unsaved drafts
  are not searched, and workspace replacement is not provided.
  Search uses the bounded Quick Open index and editor filesystem exclusions.
  Each search stops at 500 matches, approximately 16 MiB of scanned text, or
  approximately 500 ms after indexing; limits are checked between files.
  The UI reports truncation and skipped unreadable/non-text files.
- **View > Problems** (`Cmd/Ctrl+Shift+M`) combines live Monaco diagnostics for
  open files with saved-file Niral LSP checks of unopened `.niral` and `.nrs`
  files. Other languages have open-file diagnostics only when a built-in worker
  provides them. Project checks run on opening the IDE, every 30 seconds, on
  window focus, and through the panel's refresh button. They use the guarded
  Quick Open index, scan at most 1,000 supported files in batches of eight, and
  retain at most 2,000 disk diagnostics (500 per file). Progress, partial results,
  skipped files and failures are reported; this is not an exhaustive build check.
  Filter by severity or file/message, then select a problem to jump to its
  location. Disk revisions and live versions are checked before navigation;
  open-buffer markers take precedence over saved-file results. Problems shares
  the bottom panel without destroying terminal sessions; the selected sidebar
  and panel view survive refresh.
- Open-file disk revisions are checked every three seconds while the page is
  visible, and on focus/visibility return, in batches of up to 16 files. Focus
  also refreshes expanded Explorer folders. Clean buffers reload automatically
  without formatting or saving; an active editor's view position is preserved,
  but automatic reload resets its undo history. Dirty buffers keep their text
  and original revision, with saving blocked until explicitly reloaded.
  Missing or unreadable files retain their editor copy as a recovery draft,
  even when previously clean. Download needed text before confirming reload.
  Responses arriving after edits, saves, closes or moves are ignored; checks
  pause during Git/Explorer mutations. Failures appear in the status bar and
  retry on the next check. This is polling, not an atomic filesystem watch.
- Save with `Cmd/Ctrl+S`, or save all with `Cmd/Ctrl+Shift+S`. Tab switches preserve
  editor state and unsaved content. Open tabs, their order, and the active file
  are remembered per project in this browser. Modified file contents and their
  original disk revisions are backed up separately to browser local storage on
  each edit, and recovered after refresh or reopening the IDE. Recovery also
  reopens drafts whose tab metadata was lost. Recovered files remain unsaved;
  recovery never writes project files automatically.
  If a disk revision changed or the file is unavailable, the draft stays open
  with a warning and saving is blocked. Download the unsaved copy before using
  **Reload from disk**, which requires confirmation to discard modified text.
  An unchanged disk file can be saved normally. Successful saves, undoing back
  to the saved content, and explicit discards remove the corresponding backup;
  edits made during a save remain backed up. If the disk already contains the
  recovered content, its redundant backup is cleared.
  Closing a modified tab offers **Save**, **Don't Save**, and **Cancel**. Failed
  saves leave the tab open. Navigating away or refreshing with unsaved edits
  still requests confirmation. Storage failures display a warning without
  interrupting editing, and malformed drafts are retained rather than deleted.
  If an IDE window detects that another window updated a backup, it refuses to
  replace or remove that backup and warns that its own edits need saving or
  downloading. This check is best-effort, not simultaneous editing support.
  Drafts are scoped by project and file on this Studio browser origin. They are
  unencrypted local browser data, may contain sensitive source text, and remain
  after logout or session expiry for recovery after signing in again. They are
  not synced across browsers or Studio origins/ports. Clearing site data removes
  them; private browsing, storage limits, browser eviction, and abrupt failures
  can prevent recovery. Browser backup is not a substitute for saving files.
- Run, stop, restart, open the project preview, follow logs, or download output.
- Open interactive shells through the terminal activity icon or **View > Terminal**.
  Use **+** for another shell, select a session tab to switch, or rename a tab
  with the pencil control. The panel also provides clear, kill, maximize, hide,
  and draggable resizing controls. **Output** retains the managed server's logs.
  `Ctrl+Backquote` toggles the terminal; `Ctrl+Shift+Backquote` creates another.
  Standard shell input, history, ANSI colors, full-screen terminal programs,
  paste, and `Ctrl+C` are handled by xterm.js and node-pty.
- Saves reject stale revisions instead of overwriting external edits. On a
  conflict, download the draft or reload the disk version.

Editing is limited to UTF-8 text files up to 1 MiB. Symbolic links, hard-linked
files, paths outside the registered project, and `.git`, `node_modules`, and
`.niral` are excluded from editing. Directory listings show up to 1,000 entries;
Quick Open indexes up to 200 directories and 10,000 files and reports truncation.
File saves preserve the selected document's LF or CRLF convention.

### Workbench tools

Open **Live preview**, **Server inspector**, **Local history**, or **Tests** from
the activity rail, View menu, or command palette. Tools share a dock beside the
editor (stacked on narrow screens); switching tools preserves editor buffers
and terminal sessions. The selected tool is remembered per project/browser.

- **Live preview** embeds the running managed app with selectable viewport
  widths, relative-path navigation, reload, and an element-inspection toggle.
  Inspection opens the source location of hydrated development-mode `.niral`
  elements; JSX, server-only markup, and arbitrary third-party elements do not
  have these markers. Dirty files must be saved or reloaded before source
  navigation. The frame uses `localhost`, keeping Studio's `127.0.0.1` login
  cookie out of app requests; app login cookies on those hosts are separate.
  Preview messages require the expected frame, origin, and channel. Apps that
  forbid framing or lack the current development bridge cannot be inspected.
  Source markers are compiled in, so the toggle asks the dev server to enable
  them and reloads the frame; dev builds carry no marker code while inspection
  is off. The setting lasts ten minutes, applies to every client of that dev
  server, and does not affect production builds or captured traces. A selected
  element shows its tag and `path:line`, with **Ask DI about this**: that opens
  the file, reveals the DI panel, and seeds the composer with the element's
  location and an attached editor snapshot. Nothing is sent until you press
  Send, and an existing draft message is never overwritten.
- **Server inspector** lists route/RPC status, timing, failures, load spans,
  and source links from the managed dev server. Payload capture is off by
  default and requires confirmation. It lasts ten minutes, is bounded and
  key-redacted, and is shared by clients inspecting that dev server. Strings
  and positional arguments may still contain secrets: redaction is not a
  complete scrubber. Toggling capture clears previous records; Clear removes
  records without disabling capture. The server retains at most 100 traces,
  32 load spans per trace, and bounded payload previews. Expiry hides payloads;
  Clear or disabling capture also discards stored records. Studio does not
  forward its browser cookies, capture request headers, or replay requests.
- **Local history** records the previous and resulting contents of successful
  Studio saves, independently of Git. Select a version to compare it with the
  current editor buffer, then restore the whole version or checked diff hunks.
  Restoration requires confirmation, rejects changed buffers/disk revisions,
  and creates one undoable editor change. It does not write to disk until Save.
  History lives in Studio's private, unencrypted data directory and may contain
  sensitive source text. Retention is bounded to 40 versions per file, 200 per
  project, and approximately 20 MiB per project. It is not a backup: external
  edits, renames and deletions are not independently checkpointed, and deleted
  files must first be recreated before restoring them. A differing byte-order
  mark requires restoring the encoding outside the editor. If the pre-save
  checkpoint fails, saving is blocked; failure to archive the resulting save
  displays a warning without undoing that save.
- **Tests** explicitly discovers Niral's top-level `tests/*.test.js` files and
  supports whole-suite, file, and individual runs, name/path filtering, failure
  details, captured output, test-file source jumps, Watch, and Stop. Discovery
  imports modules and executes their top-level code, but not registered test
  bodies. Each run uses a fresh trusted child process, with a two-minute limit,
  at most four concurrent runners, 1,000 displayed tests and 64 KiB of output.
  Watch debounces project changes and ignores `.git`, `.niral`, and
  `node_modules`; generated files elsewhere may trigger another run. Watch
  continues when its view closes until disabled, stopped, logged out, or the
  project/Studio is closed. Tests share state across windows of the same login
  session. Run only trusted projects; neither tests nor terminals are sandboxes.

A checkout uses its colocated Niral framework; a standalone installation uses
its installed `niral` package. Preview inspection, payload capture, and structured
test discovery/selection require framework support. An older test runner is
rejected before discovery rather than silently executing the whole suite.
Restart Studio and its managed dev server after framework/backend updates.

The IDE's JavaScript loads only on its route. Monaco, its icon font, CSS, and
language workers are bundled locally, with no runtime CDN. Dynamic stylesheets
use the page's CSP nonce. IDE routes permit inline style attributes for Monaco's and xterm's
generated positions; other pages prohibit them. Scripts and workers remain
same-origin only, without inline scripts or evaluation. The build
checks Monaco's and xterm's stylesheet injection points and fails if they change upstream.
Niral highlighting includes embedded script/server languages and CSS, while
`.nrs` files recognize NiralScript keywords. JavaScript/TypeScript, HTML, CSS,
and JSON use Monaco's built-in language workers; NiralScript does not yet have
semantic tooling. This is not the complete VS Code application: extensions,
debugger, and file rename/delete are not implemented.
The terminal/output panel starts closed on a project's first visit. The browser
remembers Explorer versus Source Control, sidebar visibility, Terminal versus
Output, panel visibility/maximization, and the selected terminal session for each
project. Refresh restores those selections; a terminal that has closed falls back
to an available session. Invalid or unavailable browser storage uses the defaults.
Temporary menus, command/file pickers, and confirmation dialogs are not restored.

### Source Control

The branch icon in the activity rail or **View > Source Control** opens local Git
status, separate staged/unstaged lists, individual stage/unstage controls, a
commit form, a local-branch selector, and repository setup/remote controls. Selecting a changed file
opens a read-only Monaco comparison: HEAD versus index for staged changes, or
index versus disk for unstaged changes. Narrow panes use an inline comparison.
Renames appear as a deletion and addition; stage both to include the full rename.
Status refreshes on window focus, every 15 seconds while the panel is visible,
and through the refresh control.

- **Initialize Repository** appears when the project has no repository. Confirm
  the project path to create a local `main` branch; existing files are not staged
  or committed. Review ignored files and secrets before staging.
- **Clone Repository** is the folder/Git icon in the panel heading. Enter an HTTPS
  or SSH URL (or absolute local repository path), an existing absolute parent
  folder, and a new folder name. Existing destinations are never overwritten.
  A successful Niral clone is registered and offers an **Open project** link;
  it does not navigate away automatically. A root-level `routes` folder is
  required to register the clone. Failed or non-Niral clones are not deleted;
  inspect the reported destination before retrying with a new folder name.
- **Create Branch** creates and switches to a branch from the current HEAD. It
  requires an initial commit and a clean working tree. **Add Remote** adds a
  named remote without contacting it; select the remote below the branch selector.
- Remote icons provide **Fetch**, **Pull Changes**, and **Push Changes**. Fetch
  updates remote refs without changing open files. Pull requires a clean working
  tree and only fast-forwards the current branch from the same-named branch on
  the selected remote; it never merges, rebases or automatically stashes changes.
  Confirmed push publishes only the current branch and sets its upstream. Force
  pushes, automatic tag pushes and multi-URL remotes are not supported.
- Network actions allow HTTPS, SSH and absolute local repository paths. New URLs
  cannot contain embedded credentials or query tokens. Configure credentials
  through your Git credential manager or SSH configuration/agent before using
  these controls. SSH uses batch mode and requires an already-trusted host;
  interactive authentication and custom SSH commands belong in the terminal.
  Network errors do not echo transport output, which can contain credentials.
- Git must be installed on Studio's PATH. The opened project must itself be the
  repository root. Nested projects cannot change their parent repository through
  this panel. Linked worktrees are supported when opened at their own root.
- Commit includes only staged changes and requires a message. Git identity,
  hooks, filters, and signing configuration still apply. Hooks execute with your
  account's privileges: only open trusted repositories. Local commands have a
  20-second timeout; network commands have a 90-second timeout. Output is bounded;
  interactive or longer operations belong in the terminal.
- Save all editor buffers before Git actions. During an action the editor is
  read-only. Switching branches requires a clean index and working tree,
  including no untracked files. Branch switches, branch creation, pulls and discards reload unchanged
  open buffers; if a file disappears or cannot be read, its editor copy is kept
  and marked modified instead of silently closed.
- Discard requires confirmation and restores only a tracked file's unstaged
  changes from the index. It keeps staged changes and never deletes untracked
  files. Repository revisions reject stale actions, including stale discard
  confirmations. Remote configuration and refs also participate in revision
  checks. Cancel and reopen a confirmation after external changes. These checks do
  not lock out Git or filesystem changes made by external tools.
- Binary and oversized files can be staged and committed, but cannot be compared
  in the editor. Comparisons are limited to UTF-8 text up to 1 MiB per side.
  Symbolic links, submodules, special files, and merge conflicts require the
  terminal. Conflict resolution, stash, remote editing/removal, rebasing, merging,
  and branch deletion are not included in this milestone.

Git APIs use the same authenticated, same-origin protection as file APIs. Commands
use argument arrays and literal pathspecs, not shell interpolation. Inherited
`GIT_*` variables are cleared so they cannot redirect operations outside the
registered project. No new root framework dependencies are needed.

Each terminal is a real shell running with your OS account's privileges, starting
in the project directory. Terminal commands are **not** restricted by the file
editor's path rules; they can access your machine just like the OS terminal.
Only use trusted commands. Unix uses `$SHELL` (or `/bin/sh`); Windows uses PowerShell.
Up to eight shells per project/browser login and 32 across Studio are allowed.
Other login sessions cannot access their input or output. Hiding the panel and
switching tabs do not stop shells. Reloading the IDE reconnects to existing shells
with bounded output replay (256 Ki characters); terminals are not persisted to disk.
The IDE keeps inactive tabs alive while open. Abandoned sessions are closed after
ten minutes without a connection or keepalive. Logout, project removal/deletion,
and Studio shutdown close the corresponding shells. Killing a shell terminates
its running work; intentionally detached/background services may outlive a shell.

## Data And Recovery

State is separate from project files:

| OS | Default location |
| --- | --- |
| macOS | `~/Library/Application Support/Niral Studio` |
| Windows | `%LOCALAPPDATA%\NiralStudio` |
| Linux | `$XDG_STATE_HOME/niral-studio`, or `~/.local/state/niral-studio` |

The directory contains administrator/password-hash state, signed-session secrets,
session records, the project registry, and a running-instance lock. New directories
and files use private POSIX permissions; Windows uses the account directory's ACLs.
Keep this directory private. Runtime logs are held in memory, not persisted.

### Lost Credentials

A forgotten username can be read directly: `auth.json` in the directory above
stores the administrator's username in plaintext. Only the password is hashed
(scrypt), so it cannot be read or recovered from that file.

A forgotten password cannot be read back, but it can be replaced without losing
the account. Stop Studio, then run:

```sh
niral-studio reset-password
```

It prints the existing username, asks for a new password twice without echoing
it, and changes nothing if the entries differ or the password is shorter than
12 characters. The username, project registry, project files, local history and
saved DI conversations are all kept. Every existing session is signed out, so
log in again afterwards. Passwords are never taken as command-line arguments,
which would store them in shell history.

`reset-admin` is the heavier, rarely needed option:

```sh
niral-studio reset-admin
```

It discards the administrator entirely — username and password hash — deletes
every session record, and rotates the session-signing secret. Studio then asks
for a new setup link and a new administrator. Projects and files are still
preserved, but saved DI conversations are addressed by username, so they become
unreachable unless the same username is chosen again. Prefer `reset-password`
unless the username itself must change.

Use the same `--data-dir` with either command if you customized it.

This command requires only the ability to stop Studio and write to its data
directory. It proves no identity, so the administrator password protects the
local HTTP interface, not the data directory itself. Anyone with that
directory's contents can already read the project registry and chat archives.
Keep the directory private and rely on OS account permissions. There is
deliberately no HTTP endpoint for resetting the administrator.

## Platform Requirements

The IDE terminal uses the native `node-pty` package. Allow its dependency install
scripts if your package manager prompts. A supported prebuilt binary is preferred;
platforms without one need node-gyp's compiler/Python prerequisites. Studio's
postinstall step repairs executable permissions on the packaged macOS helper;
run `npm --prefix studio run postinstall` when install scripts were disabled.

macOS uses `open` with Terminal and Visual Studio Code. Windows uses PowerShell
and finds VS Code in its standard per-user or Program Files installation.
Linux requires `xdg-open`, `code` on PATH, and `x-terminal-emulator` for the
terminal action. A missing launcher produces an error in the dashboard.

macOS is the locally exercised platform. Windows/Linux command construction is
unit-tested; actual launch behavior on those operating systems still needs testing.
This milestone does not install desktop shortcuts, a native launcher, service
configuration, DI UI, or AI integrations. Those remain later work.

## Verification

```sh
npm --prefix studio test
```

Tests use temporary directories and real loopback servers. They cover setup,
login, throttling, session revocation/recovery, host/origin restrictions, project
creation/opening, NiralScript rendering, process lifecycle, occupied ports,
shutdown, registry persistence, static assets, OS launcher argument safety,
project-scoped file access, bounded file indexing, and stale-save conflicts.