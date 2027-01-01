# Changelog

Changes to the package, newest first, in plain words. This list starts at
0.21.10; for earlier versions see the commit history.

## 0.21.12

- Stopping an agent now always ends its Codex within about five seconds, even
  when Codex ignores the first stop. Before, such a Codex kept running after
  the agent was gone. A Codex that stops when asked still stops at once.

## 0.21.10

- Browser helper updated. Nothing changes in how you use your agent.
- On Windows, a browser file that is busy for a moment no longer stops a
  message or the agent.
