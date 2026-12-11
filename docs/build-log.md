# Build log

Places where the AI was wrong while building this project, and how a reviewer or a test caught it. One dated entry each.

- 2026-12-12 (Task 14): the plan said to abort an answer on the request's `"close"` event. In current Node that event
  fires as soon as the request body has been read, so a listener attached after the handler's first `await` never
  hears the client leave. The test that drops the connection mid-answer caught it; the stream now listens on the
  response's `"close"` and treats a close before `end()` as the client leaving.
