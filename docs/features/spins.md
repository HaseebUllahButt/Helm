# Spins: public links (`helm share`)

The owner calls these "spins": a public https link to a port on one of
their machines, served by the VM. It ends by itself after 3 hours unless
kept. `helm spin` is an alias of `helm share`. An agent can open a link
beside chat with `helm canvas <spin-url>`. The new-tab link remains available
for websites that cannot run inside a frame.

## Share a port
- **Prove:** start a test app on port 5173, then:
  ```sh
  $V rpc share.add '{"port":5173,"name":"mytest"}'   # "url": null here
  $V key Control+Shift+s; $V click "Spins"; $V text
  $V click mytest; $V click Stop; $V rpc share.list                    # "shares": []
  ```
- **Proof:** the row "mytest" with the time that is left, then after Stop
  "No Spins now." One screen shows the links of all machines.
- **New link:** the first visit makes Caddy get a certificate (6-10 s). The
  command opens the link itself and says "Live" only after an answer; a TLS
  alert or a timeout means wait, not `share setup`. The hub marks its own
  fault pages with `x-helm-link`. Caddy asks the hub first; the hub never
  answers "no" from a discovery that began before the question.
- **Traps:** start the app before sharing it; Helm checks both loopback
  addresses and refuses a closed port. The private copy has no VM, so `url` is null and the page says
  "No machine in your network has a public address yet". A real link needs
  the real network; use `--private` or `--password` for anything not meant
  for the public, and stop it when done. `--keep` only when the owner asks.
  A link made from a chat (`HELM_SESSION_ID`) on its own machine notes that
  chat; deleting the chat stops it. Kept links never belong to a chat.
- **Tests:** `test/share-links`, `share-private`, `share-expiry`,
  `share-flow`, `share-recovery`, `share-input`, `tunnel-flow`, `tunnel-ports`, `proxy`;
  `test/browser/private-links`.

## Speed
- **Rules:** a page's files travel as HTTP that Helm itself answers on the
  sharing machine (share-http.js): tunnels stay open between files even when
  the app closes each connection, the request leaves with the tunnel open,
  and text is compressed there, so both slow legs carry less. See
  [share-flow-control](../share-flow-control.md).
- **Never compressed:** live streams, range requests, HEAD, replies with an
  encoding or `no-transform`, small and binary files. WebSockets stay raw.
- **No cache on the hub, on purpose:** the phone's own browser keeps files by
  the app's headers. A hub copy would save the first visitor nothing, could
  show an old build of a dev server, and must never hold a private reply.

## The webhook Spin
- **Rules:** webhook schedules on a machine share one Spin,
  `helm-hooks-<id>`. It is not in `shares.json`: the running Helm lists it
  while a webhook task is on. Stop (app or `helm share stop`) pauses every
  webhook task there; `helm schedule resume` opens it again. An older
  machine cannot stop it; the app says so.
- **Prove:** `$V rpc schedule.save` a `"type":"webhook"` task on a chat.
  Spins shows "Stop pauses its webhook tasks". Press Stop: the row goes and
  a note names `helm schedule resume`.
- **Tests:** `test/schedules`, `share-cli`.

## Private links
- **Prove:** `test/browser/private-spin-e2e` runs the real sign-in, share
  gate, daemon tunnels and plain Vite behind a private TLS gateway. It
  checks default localhost, IPv4, IPv6 and all-address listeners, exact
  return URLs, existing sign-in, live reload and automatic recovery.
- **Sign-in:** the Helm home keeps the destination in this tab until it
  posts a one-use pass to the spin. Each spin gets its own host-only,
  secure cookie; never broaden Helm's session cookie to all subdomains.
- **Traps:** pairing links replace the URL fragment. Preserve the pending
  destination across that change and reloads, and carry it when opening
  local Helm. A newly created name must refresh the hub's share list even
  when another spin just warmed its cache.
- **Access checks:** a known link keeps its decision for at most five seconds.
  The next request checks the source machine before it uses an old tunnel.
  A slow unrelated machine does not delay that check. Old discovery replies
  cannot replace newer source replies. Open WebSocket connections, live
  streams and downloads close at expiry, when the visitor loses access, or
  after the next source check finds that the link stopped or changed. A late
  answer is not a "no": an open connection waits up to 30 seconds for it, and
  then closes. New requests wait 4 seconds.
  Unknown names share one discovery per
  second; a new name can wait up to one second on its first visit.
- **Names:** app and CLI creation check other online machines. Offline
  machines do not reserve names. If two machines later report the same name,
  the hub refuses both links with a clear conflict page. Warm links find a
  later conflict through background discovery. This is not a central name
  reservation, so simultaneous creates can still conflict.
- **Sign-in traffic:** form bodies have a 4 KiB byte limit and a ten-second
  deadline. Attempts count before the body arrives. Only the local HTTPS
  proxy can supply a visitor address. These checks do not stop network floods.
- **App hosts:** Helm sends `Host: localhost:<port>` for HTTP and
  WebSockets. The link host goes nowhere else: X-Forwarded-Host, Forwarded
  and similar headers are dropped, and Origin/Referer on the link become
  `http://localhost:<port>`. Dev servers (Express, Vite, webpack) check all
  of these. `--preserve-host` sends the link host in Host and
  X-Forwarded-Host for apps that need it.
- **Tests:** `test/share-private`, `share-links`, `loopback`, `tunnel-ports`;
  `test/browser/private-links`, `private-spin-e2e`.

## `helm forward`: a dev server on the owner's machine
- **Use:** the agent runs `helm forward <port>` on the machine with the app
  and gives the owner only the `http://localhost:<port>` link it prints.
  No --to: Helm picks the machine where the owner used the Helm app last
  (`protocol/owner-seen.js`: the hub notes person-only RPCs from a device
  served over loopback; agents and Caddy visits do not count).
  `helm share <port> --to <machine>` is the same command.
- **Phone:** a phone cannot open localhost. Each daemon notes the device that
  last drove a chat there (`ownerDevice`), on any route. When the newest one
  is a phone, `helm forward` without --to opens nothing and names the
  `helm share` command. It never makes a public link by itself.
- **Design:** two halves with one id in `~/.helm/forwards.json`. `out` on
  the app's machine allows that port for tunnels; `in` on the owner's
  machine is a listener the Helm service owns. No Spin is made. Each
  connection opens its own stream, so app restarts and network drops
  heal on the next load. Failures give a 502 page naming the machine, the
  port and the reason (`x-helm-forward: app|refused|unreachable`).
- **Route:** a connection takes the direct channel to that machine when
  requests to it go direct (hub-mesh.js `tunnel`, the same choice `helm
  status` shows), else a hub. The far side takes a direct stream only from
  another machine of the network, to the same allowed ports. A direct open
  that fails before any byte moved (an older Helm refuses it, the channel
  is down, no answer in 3 s) goes to the hub; one that fails later is never
  replayed. A connection stays on the route it opened on, so a screen that
  opened before the channel was up stays on the hub until it reconnects.
  Stream bytes wait while 256 KiB is queued on the channel, so pings and
  requests on it never wait behind megabytes of video; a stream frame that
  cannot be sent closes the channel, which frees the far socket.
- **Lifetime:** 3 hours unless --keep or --for. A restart reopens the
  same local port. A stop on either machine removes its half and tells the
  other; an away machine is told when it is back (`pending`). A refused
  `in` half asks the other machine and goes if its half is gone.
- **Tests:** `test/forward-service`, `forward-direct`, `share-private`, `tunnel-ports`.

## Access checks

- Refuse Helm's own port in new links and existing link files. Forwarded
  requests cannot use local sign-in, even when their host says localhost.
- Private links need a pass signed by a current machine. Old shared-key
  cookies stop working. The browser gets a new pass through the app.
- Test `test/security-routes`, `share-private`, `share-links`, and `loopback`.
