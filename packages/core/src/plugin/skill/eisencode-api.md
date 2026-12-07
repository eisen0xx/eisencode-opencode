## [API](https://eisencode.tech/docs/api)

Eisencode exposes an HTTP API from its server.

In Code Mode, use the built-in `eisencode` tool namespace first, called inside
`execute` as `tools.eisencode.*`; find its tools with Code Mode's `search`, for
example `search({ namespace: "eisencode" })`. For anything they do not cover, call
the API with `fetch("eisencode:///api/...")`. It reaches this Eisencode server,
already signed in, and uses the session's directory. `current` in place of a
session ID names the calling session:

```js
const session = await (await fetch("eisencode:///api/session/current")).json()
```

Read `skill://eisencode/api.md` for the available endpoints, then the file it
points to for the group you need.
