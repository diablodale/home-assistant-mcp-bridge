# Home Assistant (local) for Claude Desktop

A [Claude Desktop extension](https://github.com/modelcontextprotocol/mcpb) (`.mcpb`) that connects
Claude Desktop to Home Assistant's built-in
[Model Context Protocol Server](https://www.home-assistant.io/integrations/mcp_server/) integration
over your local network.

- **Local only.** Claude Desktop talks to Home Assistant directly from your computer. Your Home
  Assistant instance does not need to be reachable from the internet. Claude's built-in custom
  connectors connect from Anthropic's cloud, so they do need that.
- **No dependencies.** A single Node.js file with no npm packages. It runs on the Node.js runtime
  that ships with Claude Desktop.
- **Token stored encrypted.** Claude Desktop keeps your long-lived access token encrypted, not
  in a plain-text config file. See the [security notes](#security-notes) for where it is still
  shown.

## How it works

Claude Desktop starts the bridge as a local MCP server and speaks JSON-RPC to it over stdio. The
bridge forwards each message as an HTTP `POST` to Home Assistant's Streamable HTTP endpoint
(`/api/mcp`) with your token as a `Bearer` credential, then relays Home Assistant's response back.

```text
Claude Desktop ──stdio──▶ bridge (server/index.js) ──HTTP(S) on your LAN──▶ Home Assistant /api/mcp
```

## Requirements

- Claude Desktop with extension support.
- Home Assistant with the **Model Context Protocol Server** integration added
  (Settings → Devices & services → Add integration → *Model Context Protocol Server*).
- A Home Assistant user and a **long-lived access token** for it.

## Install

1. Download the latest `.mcpb` file from the [Releases](../../releases) page.
2. Open it with Claude Desktop (double-click it, or drag it onto Settings → Extensions) and choose
   **Install**.
3. Fill in the settings below, then enable the extension.
4. In a chat, click **+** → **Plugins** → **Connectors** and check that **Home Assistant (local)**
   is switched on. Then ask something like "What's the current state of my house?"

### Settings

| Setting | Description |
| --- | --- |
| **Home Assistant MCP URL** | For example `http://homeassistant.local:8123/api/mcp`. See [Which URL](#which-url) below. |
| **Long-lived access token** | In Home Assistant, open your profile → **Security** → **Long-lived access tokens** → **Create token**. |
| **Allow self-signed HTTPS certificate** | Turn on only if the URL is `https://` and Home Assistant uses a self-signed certificate. This disables certificate verification for the bridge. |

### Which URL

The integration's page in Home Assistant (Settings → Devices & services → **Model Context
Protocol**) lists the URLs it serves. Use the **Main URL** unless you want to limit Claude to a
single tool set.

| URL | Exposes | Account needed |
| --- | --- | --- |
| **`/api/mcp`** (Main URL, the default) | Depends on its [options](#main-url-options) | Depends on its [options](#main-url-options) |
| **`/api/mcp/assist`** (Device control) | Only the **Device control** tool set: read and control exposed entities | Any account, including **non-admin** |
| **`/api/mcp/homeassistant`** (Home Assistant) | Only the **Home Assistant** tool set, which can access all entities, run any action, and create, change or delete configuration such as areas, labels and entity settings | Administrator, always |

Home Assistant's [list of AI tools](https://www.home-assistant.io/integrations/llm/#list-of-home-assistant-ai-tools)
says which tool is in which set and whether it reads or changes things.

Home Assistant also offers a prompt: its own instructions for using its tools. It appears under
**+** → **Plugins**, and choosing it adds those instructions to the chat. The tools work without
it. For the Main URL, Home Assistant names this prompt "Merged LLM API" with a generated
description, so the bridge shows it as **Home Assistant instructions** with a short tooltip.
If Home Assistant sends its own title or description, the bridge keeps those instead.

#### Main URL options

The gear icon next to **Main URL** opens options that apply **only to `/api/mcp`**. The two
individual URLs ignore them: they always offer their whole tool set, including tools that make
changes, with the account rules in the table above.

| Option | When on | When off |
| --- | --- | --- |
| **Expose all AI tools** | Offers every tool set, including sets that integrations add later | Offers only the tool sets you select |
| **Require an administrator account** | Only administrator accounts may use the Main URL | Non-admin accounts may use it too; some tools still always need an administrator |
| **Read-only** | Offers only tools marked as not changing anything: Claude can look but can't switch devices or change configuration | Also offers tools that make changes |

Turning on **Read-only** is a good way to let Claude answer questions about your home without
letting it change anything.

Device control can only see and control the entities you expose to voice assistants
(Settings → Voice assistants → **Expose**), and its tools depend on what you expose: for example,
the light tool appears only once a light is exposed. Check that list if Claude says it can't find
a device or can't do something.

## Troubleshooting

When a request fails, the bridge returns the error to Claude, so the message below appears in
the chat as the tool's result. To see which tool Claude used, expand the tool block above its
reply.

Claude Desktop's logs are in its logs folder (macOS: `~/Library/Logs/Claude/`, Windows:
`%LOCALAPPDATA%\Claude\logs\` or `%APPDATA%\Claude\logs\`):

- `mcp-server-Home Assistant (local).log` shows the extension starting and stopping, and the
  tool list being loaded. It may not list individual tool calls.
- `main.log` contains the bridge's own messages, on lines with `[ha-mcp-bridge]`, such as the
  URL it forwards to and any HTTP errors from Home Assistant.

| Message | Likely cause |
| --- | --- |
| `HTTP 401 (token rejected …)` | The token is wrong, expired, or was deleted. Create a new one. |
| `HTTP 403 (forbidden …)` | The token's user is not an administrator. `/api/mcp/homeassistant` always needs one, and `/api/mcp` does while its **Require an administrator account** option is on. Use `/api/mcp/assist`, or turn that option off. |
| Claude says it can't turn something on or off | The Main URL's **Read-only** option is on, or the entity isn't exposed to voice assistants. |
| `HTTP 404 (not found …)` | The MCP Server integration isn't added, or the URL path is wrong. |
| `Could not reach Home Assistant … ECONNREFUSED / ENOTFOUND` | Wrong host or port, or Home Assistant isn't reachable from this computer. Try the IP address instead of `homeassistant.local`. |
| `… SELF_SIGNED_CERT_IN_CHAIN` / `DEPTH_ZERO_SELF_SIGNED_CERT` | Self-signed HTTPS. Turn on **Allow self-signed HTTPS certificate**, or use `http://` on your LAN. |

## Security notes

- The bridge only connects to the URL you configure. It never logs your token.
- Claude Desktop shows the token in plain text under **Advanced options** → **Environment
  variables** (as `HA_TOKEN`), on both the extension's page and its **Local MCP servers**
  entry. Keep that section closed while sharing your screen or taking screenshots. An extension
  can't hide it, because Claude Desktop passes settings to the bridge through those variables.
- Create the token for a dedicated Home Assistant user with only the access Claude needs, so a
  leaked token can do little. If it is ever seen, delete it in Home Assistant (profile →
  **Security**) and create a new one.
- Claude can use any tool the chosen URL offers, with the rights of the token's Home Assistant
  user. To limit that:
  - use the Main URL with **Read-only** on, so Claude can look but not change anything; or
  - use a dedicated non-admin user with `/api/mcp/assist` and a short list of exposed entities.
- Over plain `http://`, the token is sent unencrypted across your LAN. Use `https://` if your
  network isn't trusted.

## Development

The bridge is [`server/index.js`](server/index.js). The tests spawn it against a mock Home Assistant
endpoint and need only Node.js 22 or later:

```sh
npm test
```

To validate the manifest and build the `.mcpb` file with the official
[`mcpb` CLI](https://github.com/modelcontextprotocol/mcpb):

```sh
npm run validate
npm run pack      # writes dist/home-assistant-mcp-bridge.mcpb
```

The icon is drawn by [`scripts/make-icon.js`](scripts/make-icon.js), which has no dependencies.
After changing the design, run `npm run icon` to rewrite `icon.png` and `assets/icon-*.png`.

### Releasing

1. Bump `version` in `manifest.json` and `package.json`.
2. Push a tag named `v<version>`, for example `v1.0.1`.
3. The [release workflow](.github/workflows/release.yml) runs the tests, builds the `.mcpb`, and
   attaches it to a GitHub release for that tag.

## License

[Apache License 2.0](LICENSE)

This project is not affiliated with or endorsed by Home Assistant, the Open Home Foundation, or
Anthropic. "Home Assistant" is a trademark of the Open Home Foundation.
