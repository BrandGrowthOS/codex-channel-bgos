# Changelog

Changes to the package, newest first, in plain words. This list starts at
0.21.10; for earlier versions see the commit history.

## 0.21.11

- The browser returns a ready response without waiting for the next polling
  interval. You can cancel a pending action or tool list.
- A paired agent can open its own browser from a signed turn, including the
  first turn after a restart. An owner Stop still holds.
- On Windows the browser helper can exit cleanly after the client closes.
- A signed turn can offer Open without waiting for a timer. Pending actions
  stay on their original browser while the next turn connects.

## 0.21.10

- Browser helper updated. Nothing changes in how you use your agent.
- On Windows, a browser file that is busy for a moment no longer stops a
  message or the agent.
