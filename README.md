# agent-harness

Base harness nhỏ bằng TypeScript. Lõi `src/` không có dependency lúc chạy; app dùng `just-bash` cho sandbox. Nguyên tắc: **model đề xuất, code cho phép, bằng chứng quyết định đã xong.**

```
npm install
npm run demo     # không cần API key
npm run check    # typecheck + test
npm run build    # ra dist/
```

Mở app chat (chép `.env.example` thành `.env` rồi điền ít nhất một API key):

```
npm start
```

Cần Node 24 trở lên. Chạy với model thật (endpoint kiểu OpenAI chat completions):

```
LLM_BASE_URL=... LLM_API_KEY=... LLM_MODEL=... npm run live
```

## Dùng

```ts
const cancel = defineTool({
  name: "cancel_order",
  description: "Cancel an open order.",
  parameters: object({ id: { type: "string" } }, ["id"]),   // kiểu của args suy ra từ đây
  risk: Risk.Sensitive,                                     // bắt buộc ghi; mức này phải có người duyệt
  summary: ({ id }) => `Huỷ đơn ${id}?`,
  run: ({ id }, context) => api.cancel(id, context.secrets.token, context.idempotencyKey),
});

const harness = new Harness({ model, tools: [cancel], store: new SqliteStore("app.db") });
let result = await harness.run("Huỷ đơn A1", { actor: userId, secrets: { token } });
if (result.approval) {
  result = await harness.answer(result.sessionId, result.approval.id, true, { actor: userId, secrets: { token } });
}
result.receipts;  // việc đã thật sự xảy ra, do code ghi
```

### Agent con chạy nền

```ts
const store = new SqliteStore("app.db");                    // hoặc PostgresStore; agent chính và agent con dùng chung
const helpers = new BackgroundHelpers({ store, model, tools: [readFile, saveFile] });
helpers.start();
const harness = new Harness({ store, model, inbox: store, tools: helpers.tools });

for (const { id, summary } of await helpers.approvals(userId)) {
  await helpers.answer(id, await askPerson(summary), userId);   // hỏi người thật; các agent khác vẫn chạy
}
await helpers.stop();                                       // việc dở quay về hàng đợi, lần sau chạy tiếp
```

- Việc có `may_change` chạy từng cái một; việc khác chỉ có tool `Risk.Read` và chạy cùng lúc.
- Kết quả về sau khi agent chính đã trả lời xong thì nằm trong inbox tới câu hỏi kế tiếp.
- Token của agent chạy nền tính riêng cho từng việc theo `limits`, không trừ vào ngân sách của agent chính.

## Kiến trúc

Harness đứng giữa. AI không bao giờ chạm thẳng vào dữ liệu.

```mermaid
flowchart LR
  U([Bạn]) <--> APP[app/<br/>cửa sổ chat]
  APP <--> H[src/<br/>Harness]
  H <--> M[Model] <--> AI([DeepSeek / GLM])
  H <--> T[Tool] <--> F[(workspace/)]
  H <--> S[Store] <--> D[(data/)]
```

`src/` là lõi dùng lại được, không biết gì về `app/`. `app/` là một ứng dụng xây trên lõi.

### Một vòng chạy

```mermaid
flowchart TD
  G([Yêu cầu]) --> K[Giữ khoá phiên] --> B{Còn ngân sách?}
  B -- hết --> S([Dừng: budget])
  B -- còn --> M[Hỏi model]
  M -- gọi tool --> V{Tham số đúng?}
  V -- sai --> R[Ghi kết quả]
  V -- đúng --> P{Policy}
  P -- từ chối --> R
  P -- cho chạy --> X[Lưu checkpoint rồi chạy tool]
  P -- phải hỏi --> A[Chờ người duyệt]
  A -- không --> R
  A -- có --> X
  X --> R --> B
  M -- trả lời --> C{Verifier}
  C -- chưa đạt --> B
  C -- đạt --> D([Xong])
```

Khoá phiên được nhả mỗi khi dừng, kể cả lúc chờ người duyệt. Ngoài `budget`, vòng lặp còn dừng khi bị huỷ, model lỗi, tool lỗi lặp lại hoặc verifier không đạt nhiều lần.

### Auth, quota và credit

```mermaid
flowchart TD
  subgraph AUTH[1. Auth: một lần khi mở app]
    ENV[Đọc API key từ .env] --> HAS{Có key nào không?}
    HAS -- không --> STOP([Báo lỗi, không mở app])
    HAS -- có --> LIST[Danh sách key: deepseek#1, glm#1...]
  end
  subgraph QUOTA[2. Quota: trước mỗi lần gọi]
    L{Key này còn hạn mức hôm nay?}
  end
  subgraph PROVIDER[3. Phía DeepSeek / GLM]
    CHECK{Key đúng và còn credit?}
    CHECK -- đúng --> RUN[Chạy model] --> PAY[Trừ credit trong tài khoản]
  end
  subgraph METER[4. Ghi sổ: sau mỗi lần gọi]
    ADD[Cộng token vào data/usage.db] --> OK([Trả kết quả])
  end
  LIST --> L
  L -- còn --> CHECK
  L -- hết --> N{Còn key khác?}
  PAY -- câu trả lời và số token --> ADD
  CHECK -- hết credit hoặc sai key --> X[Bỏ key này] --> N
  CHECK -- gọi quá nhanh --> W[Cho key nghỉ 60 giây] --> N
  N -- còn --> L
  N -- không --> E([Dừng, báo lý do từng key])
```

| Bước | Ai làm | Ở đâu |
|---|---|---|
| Đọc key | App | `auth/credentials.ts` |
| Chặn theo hạn mức ngày | App | `quota/usage-meter.ts` |
| Kiểm key, trừ credit | DeepSeek / GLM | Tài khoản của bạn bên đó |
| Đếm token đã dùng | App | `quota/usage-meter.ts` |
| Nhận biết hết credit, xem số dư | App | `credit/` |

App không tự trừ credit, chỉ đếm token. Lỗi mạng hoặc lỗi server cũng làm app sang key khác nhưng không bỏ key đó. Nếu lỗi xảy ra khi đã hiện một phần câu trả lời thì app dừng, không chuyển key.

### Thư mục

| Lõi `src/` | Việc |
|---|---|
| `harness.ts` | Vòng lặp: `run`, `resume`, `send`, `answer`; giữ khoá phiên; `hooks` chạy trước và sau mỗi tool |
| `model.ts` | Interface `Model`, bản chat completions (retry, stream), bản kịch bản để test |
| `tools.ts`, `schema.ts` | Khai báo tool, kiểm tham số lúc chạy |
| `summary.ts` | Tóm tắt phần cũ của cuộc chat dài; bản gốc vẫn giữ trong store |
| `policy.ts` | Cho chạy, hỏi người, hay từ chối |
| `store.ts` | Checkpoint, phê duyệt và khoá phiên (SQLite); mỗi lần lưu chỉ ghi thêm tin nhắn mới |
| `postgres-store.ts` | Như trên nhưng cho nhiều máy: `new PostgresStore(pool)` với `Pool` của gói `pg`, gọi `createTables()` một lần |
| `mcp.ts` | Nối máy chủ MCP qua stdio, biến tool của nó thành tool của harness; tool luôn phải hỏi trừ khi ghi trong `readOnly` |
| `tasks.ts` | Hàng đợi việc cho agent chạy nền, lưu trong store: mỗi việc một người nhận, người nhận chết thì giao lại, mỗi lúc chỉ một việc được ghi |
| `background-helpers.ts` | Agent con chạy nền: AI giao việc bằng `start_task` rồi làm tiếp, `tell_task` để nhắn thêm, `wait_for_tasks` để chờ. Mặc định 3 agent cùng lúc |
| `inbox.ts` | Hộp thư giữa agent chính và agent con: kết quả, tiến độ, câu hỏi; mỗi tin được đưa đúng một lần |
| `subagent.ts` | Agent con dưới dạng một tool: chung ngân sách token. Gắn `store` thì nó xin duyệt được qua phiên chính và chạy tiếp sau khi tắt app; không có `store` thì việc cần duyệt bị từ chối. Gắn `verifier` thì câu trả lời phải qua kiểm tra; không đạt thì agent chính nhận `complete: false` và lý do |
| `context.ts` | Chọn phần lịch sử model được thấy |
| `events.ts` | Log từng bước, che trường nhạy cảm |
| `evals.ts` | Chạy bộ ca nhiều lần và đếm tỉ lệ đạt |

| Ứng dụng `app/` | Việc |
|---|---|
| `main.ts` | Chỉ khởi động: đọc cấu hình, tạo cửa sổ chat rồi chạy |
| `settings.ts` | Đọc cấu hình từ `.env`, giữ tên AI mặc định |
| `create-chat-window.ts` | Nơi duy nhất nối các phần lại: AI, tool, quyền, trí nhớ, màn hình |
| `chat/chat-window.ts` | Vòng lặp chat và bảng các lệnh `/` điều khiển cửa sổ |
| `chat/conversation.ts` | Cuộc chat đang mở: hỏi, dừng giữa chừng, `/resume`, `/clear` |
| `chat/menus.ts` | Các menu chọn AI, thư mục, mức tự đồng ý, sandbox |
| `commands.ts` | `/model` (chọn AI), `/workspace` (đổi thư mục AI được dùng), `/sandbox` (bật hoặc tắt chạy lệnh), `/status`, `/credit`, `/auto` (chọn mức tự đồng ý), `/clear`, `/undo` (hoàn tác lần sửa file gần nhất), `/resume`, `/memory`, `/help` |
| `ui/` | Ô nhập, menu, phím tắt, màu và dòng đang nghĩ trong terminal |
| `text/name.ts` | Tên của app, đổi ở đây là đổi mọi nơi |
| `text/` | Chữ hiển thị tiếng Anh (mặc định) và tiếng Việt, chọn bằng `APP_LANGUAGE` |
| `auth/credentials.ts` | Đọc API key và hạn mức từ `.env` |
| `credit/` | Xem số dư, phân loại lỗi hết tiền / sai key / quá nhanh |
| `quota/usage-meter.ts` | Đếm token mỗi ngày của từng key |
| `models/switch-model.ts` | Chuyển sang key khác |
| `history/` | Danh sách cuộc trò chuyện cũ cho `/resume` |
| `tools/history.ts` | Cho AI xem tóm lược các cuộc trò chuyện gần đây khi bạn hỏi về lần trước |
| `approval/approver.ts` | Hỏi bạn có đồng ý không, hoặc tự đồng ý theo mức đang chọn |
| `approval/approval-mode.ts` | Ba mức: hỏi hết, tự đồng ý việc đơn giản (sửa file, lệnh sandbox; nhớ qua lần mở sau), tự đồng ý mọi việc (chỉ đến khi thoát). Dựa vào `risk` của tool: `Personal` là việc đơn giản, `Sensitive` là mức mọi việc, `Irreversible` luôn hỏi |
| `memory/`, `tools/memory.ts` | Trí nhớ lâu dài trong `MEMORY.md`; ghi hoặc xoá luôn phải hỏi, kể cả khi bật tự đồng ý |
| `workspace/` | Thư mục AI được dùng và cách đổi; mỗi lần mở app quay về `workspace/` |
| `memory/learner.ts`, `memory/background-learner.ts` | Tự rút ghi chú từ câu người dùng gõ, sau 30 giây không hỏi hoặc khi mở app; tắt bằng `AUTO_MEMORY=off` |
| `workspace/attached-images.ts` | Gửi kèm ảnh khi câu hỏi có tên file ảnh |
| `workspace/undo-log.ts` | Giữ bản cũ của 50 lần sửa file gần nhất trong `data/undo/` |
| `memory/remembered-notes.ts` | Đưa ghi chú vào prompt; ghi chú đổi giữa chừng thì nối ở cuối để không mất cache |
| `tools/files.ts` | Liệt kê, đọc, ghi, sửa file trong thư mục đó |
| `tools/file-helper.ts` | Agent con đọc nhiều file rồi trả lời một câu hỏi |
| `tools/mcp.ts` | Đọc `mcp.json` và nối các máy chủ trong đó |
| `tools/sandbox.ts` | `run_command`: chạy trên bản sao, không mạng. `run_online_command`: như trên nhưng tới được các địa chỉ bạn duyệt. `run_program`: chương trình thật trên máy (`git`, `npm`), không cách ly. Hai tool sau luôn hỏi. Bật sẵn, đổi bằng `/sandbox` |
| `sandbox/real-program.ts` | Chạy chương trình thật, không đưa API key trong `.env` vào biến môi trường của nó, dừng cả tiến trình con khi bấm esc |
| `sandbox/light-shell.ts` | Cách chạy chính: `just-bash` (có sẵn Python và JavaScript) trong một tiến trình Node bị khoá quyền |
| `sandbox/linux-shell.ts` | Dự phòng khi cần chương trình thật như `git`: bubblewrap trên Linux. Trên Windows phải bật `SANDBOX_WSL=on` để chạy qua WSL; đang tắt sẵn vì từng làm Ubuntu trong WSL bị kẹt |
| `tools/web.ts` | Tìm web và đọc trang qua Tavily; chỉ bật khi có `TAVILY_API_KEY`, luôn hỏi trước |

| Khác | Việc |
|---|---|
| `examples/` | Demo không cần key, và bản chat tối giản |
| `evals/` | `npm run eval`: 4 việc thật với AI, chấm bằng file; `-- all 5` để chạy đủ 7 việc, mỗi việc 5 lần |
| `test/` | Test của cả lõi và app |
| `workspace/` | File agent được phép đọc, ghi |
| `MEMORY.md` | Ghi chú AI đọc ở mọi cuộc trò chuyện; tự tạo khi có ghi chú đầu tiên, sửa tay được |
| `LEARNED.md` | Ghi chú app tự học, tách khỏi `MEMORY.md`; sửa hoặc xoá tay được |
| `mcp.json` | Máy chủ MCP cần nối, tự tạo khi cần: `{ "mcpServers": { "tên": { "command": "npx", "args": ["-y", "gói"], "env": {}, "only": [], "readOnly": [] } } }`; bỏ `only` để lấy mọi tool |
| `data/` | Phiên, log và số token đã dùng; tự tạo khi chạy |

## Những điều được bảo đảm

- **Phê duyệt** gắn với đúng người, đúng tool, đúng tham số; dùng một lần và có hạn.
- **Tiến trình chết giữa lúc ghi:** chỉ tool `idempotent` được chạy lại, với cùng `idempotencyKey`. Tool khác nhận kết quả `unknown`.
- **Hai tiến trình cùng tiếp một session:** bên đang chạy giữ khoá phiên, bên kia nhận `Conflict`. Tiến trình giữ khoá chết thì khoá được nhả: ngay lập tức trên cùng máy, tối đa 30 giây với máy khác.
- **Policy lỗi thì từ chối, log lỗi thì không chạy tool.**
- **Mọi lần gọi model và tool đều có hạn giờ**, kể cả khi tool bỏ qua `signal`.
- `secrets` không vào store, log hay prompt, trừ khi chính tool trả chúng ra.

## Mở rộng

Mỗi bản harness chỉ là một hàm tạo `Harness` với phần riêng của nó:

| Muốn làm | Thay |
|---|---|
| Coding | tool file và lệnh; `verifier` chạy test |
| Product | tool nghiệp vụ; `policy` theo mức rủi ro; `secrets` là token của khách |
| Orchestration | lớp hàng đợi bên ngoài, mỗi task là một `sessionId`, dùng `resume` khi chạy lại |
| Nhiều máy | viết `Store` trên Postgres |
| Model khác | viết `Model` (một hàm `complete`) |

## Chưa có

- Lõi không cách ly tool: tool chạy với quyền của tiến trình. Trong app, `run_command` và `run_online_command` chạy trong sandbox, còn `run_program` thì không: nó đọc và sửa được mọi thứ bạn làm được, nên lần nào cũng hỏi.
- Tool trong một lượt chạy lần lượt, chưa song song.
- Lịch sử quá dài thì bỏ bước cũ, chưa tóm tắt.
- Đếm token theo số endpoint trả về. Endpoint không trả thì giới hạn token không có tác dụng; giới hạn số bước và thời gian vẫn có.
- Che log dựa vào tên trường, không nhận ra bí mật nằm trong văn bản tự do.
