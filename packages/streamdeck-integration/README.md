# Stream Deck Integration

Stream Deck Integration is a host VSCode extension that aggregates button information from multiple compatible providers, sends it to Stream Deck, and mediates command execution requests from Stream Deck.

**This extension does not function on its own.** It requires the Stream Deck plugin [VSCode Runner](https://marketplace.elgato.com/product/vscode-runner-287cbfd2-4508-4675-b5a2-6f75a52458b7) and at least one compatible provider extension (e.g., [Npm Scripts Deck](https://marketplace.visualstudio.com/items?itemName=ugaya40.npm-scripts-deck)) to be installed.
Normally, this extension is automatically installed as a dependency of a provider extension, so you do not need to install it separately. If you need to install it individually (e.g., for provider development), **[Install from VS Marketplace](https://marketplace.visualstudio.com/items?itemName=ugaya40.vscode-streamdeck-integration)**.

<p align="center">
  <img src="imgs/top.jpg" width="400" />
</p>

It supports multiple VSCode windows, multiple providers, and multiple Stream Deck devices, coordinating them via HTTP and WebSocket communication. This allows [custom provider development](custom-provider-guide.md) to focus solely on writing code that sends information from VSCode to Stream Deck.

## Settings

### streamdeck.port

VSCode Runner uses this port to connect to Stream Deck Integration. The default is `52375`.

If you use WSL, keep the next port (`52376` by default) available on Windows and in WSL for internal communication.

If you change `streamdeck.port`, [set the same port](../vscode-runner/README.md#port-configuration) in VSCode Runner and reload your VSCode windows.

```json
{
  "streamdeck.port": 52375
}
```

### streamdeck.providers

Configure display settings for each provider.

| Property | Type | Description |
|----------|------|-------------|
| `enabled` | `boolean` | Enable/disable the provider (default: `true`) |
| `maxSlots` | `number` | Maximum number of slots to display |
| `order` | `number` | Display order (lower values appear first) |

```json
{
  "streamdeck.providers": {
    "npm-scripts": {
      "enabled": true,
      "maxSlots": 8,
      "order": 1
    },
    "other-provider": {
      "enabled": false
    }
  }
}
```

When using multiple providers, use `order` to control display order. Set `maxSlots` to limit the number of buttons a provider can use.

## Architecture

Stream Deck Integration coordinates VSCode windows automatically. Custom providers only need to handle their own window. The details below can help you troubleshoot connection issues.

<p align="center">
  <img src="imgs/comm.png" width="700" />
</p>

### Leader and Follower

Typically, one VSCode window acts as the **Leader** and the others connect to it as **Followers**. VSCode Runner connects to the Leader at `127.0.0.1` on the configured port. The Leader routes requests to the appropriate window.

#### Leader Election Mechanism

Each window first tries to become the Leader by starting a local HTTP server. If it cannot open the port, it tries to join an existing Leader as a Follower over WebSocket. If both attempts fail, the window retries with increasing delays.

#### When the Leader Closes

When a Follower loses its connection to the Leader, it waits for a random delay of up to 500 ms and then repeats the election process.

#### Windows and WSL

WSL windows use the port immediately above `streamdeck.port` (`52376` by default) to elect and connect to their own Leader.

If Windows also has a Leader, it connects to the WSL Leader on that port and relays requests for WSL windows. Otherwise, the WSL Leader accepts connections from VSCode Runner and Windows Followers on the configured port (`52375` by default).

#### Leader-Follower Communication List

Communication occurs via WebSocket (`/ws/internal`).

**Leader → Follower:**

| Message | Description |
|---------|-------------|
| `getSlots` | Request slot list |
| `run` | Request script execution |
| `cancel` | Request execution cancellation |

**Follower → Leader:**

| Message | Description |
|---------|-------------|
| `register` | Register as Follower |
| `focus` | Window gained focus |
| `blur` | Window lost focus |
| `change` | Slot content changed |
| `disconnect` | Disconnection notification |
| `slotsResponse` | Response to `getSlots` |
| `runResponse` | Response to `run` |
| `cancelResponse` | Response to `cancel` |
| `taskCompleteForward` | Forward task completion to Stream Deck via Leader |

### Leader and VSCode Runner Communication
When VSCode Runner (the Stream Deck plugin) starts, it first attempts to connect to the Leader. Even if the connection fails, it continues to retry connecting to the Leader with a fixed delay.

#### Button Display
VSCode Runner first calls `GET /list` once when establishing connection with the Leader to retrieve the list of buttons to display. Upon receiving the button list, VSCode Runner virtually renders dynamic buttons within a dedicated page of a Stream Deck profile and displays them.

Subsequently, it calls `GET /list` to update the button display whenever it receives a `refresh` message via WebSocket from the Leader. `GET /list` is also called when [receiving command execution results](#task-execution-and-status).

`GET /list` returns the buttons the Leader collects from the active VSCode window.

#### activate/deactivate
Stream Deck displays buttons only when the active VSCode window has buttons to show. If there are no buttons to display, Stream Deck returns from the dedicated profile to the previous profile (typically the default profile).

Whether there are buttons to display is notified via `activate`/`deactivate` messages over WebSocket from the Leader.

#### Task Execution and Status
When a rendered button is pressed on the Stream Deck device, `POST /run` is called. Upon receiving the `POST /run` request, the Leader executes the target command on the appropriate Leader/Follower.

Tasks have the concept of long-running tasks and short-running tasks.

- **Long-running tasks** are commands that use VSCode's task concept. The `POST /run` result returns success immediately if the invocation succeeds. The button then shows a running state, and the result is notified via `taskComplete` message. Task success, failure, or cancellation is notified via `taskComplete` message over WebSocket from the Leader. When VSCode Runner receives `taskComplete`, it renders visual feedback on the target button indicating success, failure, or cancellation for a short period (about 2 seconds).
Build commands and similar should all be implemented as long-running tasks.

- **Short-running tasks** are commands expected to complete instantly. When `POST /run` is called, it waits for the command to complete and returns the result immediately. Running state and success/failure visual feedback are still provided. VSCode shortcuts and similar commands are better suited as short-running tasks.

Both can be easily implemented when developing custom providers.

#### Leader-VSCode Runner Communication List

**HTTP (VSCode Runner → Leader):**

| Endpoint | Description |
|----------|-------------|
| `GET /handshake` | Obtain token (on initial connection) |
| `GET /list` | Retrieve slot list |
| `POST /run` | Execute command |
| `POST /cancel` | Cancel execution |

**WebSocket `/ws` (Leader → VSCode Runner):**

| Message | Description |
|---------|-------------|
| `refresh` | Instruct to re-fetch buttons |
| `taskComplete` | Task completion notification (result: success/error/canceled) |
| `activate` | Instruct to switch to dedicated profile |
| `deactivate` | Instruct to switch to default profile |
