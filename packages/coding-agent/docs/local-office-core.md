# Local development with Office and Core

Office provides company membership, assignments and review evidence. CLI performs
the edit/test loop. Core owns provider credentials and makes protected HTTPS
calls after its sealed policy, native classification and OpenAPPA checks.

Use a separate CLI agent directory for each Office identity. Configure its
`mcp.json` with a `pioneer-office` server and a scoped Office token. A native
file-backed header resolver can keep that token out of the JSON configuration:

```json
{
  "mcpServers": {
    "pioneer-office": {
      "url": "http://127.0.0.1:8787/mcp",
      "headers": { "Authorization": "!cat /absolute/private/path/office-header" }
    }
  }
}
```

The private header file contains the Office bearer header, with owner-only file
permissions. This is an Office agent token, not a provider API key. Never commit
the file. The roster agent must have `general` membership and the required
chat/task scopes. Office's registration self response does not require company
name/ID fields; the inbox is partitioned by endpoint and registration ID.

Request Core enrollment using its installed `pioneer-api` client and specify the
task, namespaces, credential handles, destinations and operations. After native
approval, the client picks up a private scoped token file. Set only its path in
`PIONEER_CORE_AGENT_TOKEN_FILE`; never export a provider key. `/core` checks grants.

`core_tool_execute` accepts a credential handle, purpose, method, HTTPS URL and
optional body. It calls only local Core. Caller authentication headers and URL
credentials are rejected. Provider results are untrusted data. A denial never
falls back to direct network access. An approval grant and the native approved
API request switch are separate gates; the tool reports disabled execution from
Core's safe status metadata.

For model inference, set `PIONEER_CORE_INFERENCE_CONFIG` to an explicit local JSON
configuration. This registers the opt-in `pioneer-core` provider; select it with
`--provider pioneer-core --model <verified-model-id>`. Nothing changes the default
provider automatically. The configuration requires `credential` (handle only),
`endpoint` (exact HTTPS chat-completions URL), `purpose`, `model`, `name`,
`maxTokens`, `contextWindow`, and `cost` (`input`, `output`, `cacheRead`,
`cacheWrite`). Use verified provider metadata, not guessed prices or capabilities.
Raw API keys and arbitrary configuration fields are rejected.

The adapter sends model payloads only through Core, discards SDK authorization
headers and uses the existing OpenAI parser for text and tool calls. One model
request can execute the broker once; SDK retry cannot repeat it. Core buffers
the bounded provider result before releasing it after secret and lease checks,
so this is not token-by-token delivery from the provider. Configure it only when
the native grant and sealed policy permit the content being sent. The SPEC-052
grant permits synthetic checks, not uploading repository or company content.

In this source checkout, `./pi-test.sh --no-env` avoids repository dotenv loading.
Use `PI_CODING_AGENT_DIR` for the dedicated directory; use an environment containing
only required OS settings and approved local token-file paths when provider keys
must stay in Core. The normal launcher can otherwise inherit shell credentials.

Follow the repository's Guild spec, acceptance tests and handoff. `/office inbox`
shows assignments; `/office accept <cursor>` explicitly starts a model turn, while
`/office resume <cursor>` deliberately resumes accepted work. Receiving an event
does not start work. Confirm the inference route and approved data audience before
sending repository or company content. Report actual test evidence to the task
and leave work in review until reviewed; local setup is not deployment evidence.
